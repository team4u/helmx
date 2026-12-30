/**
 * builtin:workflow runs 会话分片投影、角标裁剪、字节预算与清理契约测试。
 */
import { test, vi, beforeEach } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest, type ConversationSummary, type HelmxEventFrame, type PluginSessionDocHandle } from '@helmx/protocol'
import type { PluginHost } from '@helmx/kernel'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  CONVERSATION_ACTIVITY_CAPABILITY_ID,
  CONVERSATION_DEPTH_CAPABILITY_ID,
  type ConversationActivityCapability,
  type ConversationDepthCapability,
  type WorkflowRunSessionDocState,
  type WorkflowRunSummary,
  type WorkflowRunsSignalDocState,
} from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  createRunsProjection,
  enforceRunsShardByteBudget,
  MAX_PROJECTED_RUNS_PER_CONVERSATION,
  MAX_RUN_BADGE_ENTRIES,
  MAX_RUNS_SHARD_BYTES,
  slimProjectedRun,
  type WorkflowLocalizedBadgesDocState,
} from '../src/workflow/projection.js'
import {
  createMemoryKvStore,
  formatResultPreview,
  MAX_HEADER_NODES,
  MAX_HEADER_PROGRESS,
  RunRepository,
  slimNodeForHeader,
  WorkflowService,
  type RunHeader,
} from '../src/workflow/runs/index.js'
import { runWorkflow } from '../src/workflow/dsl/index.js'
import type { WorkflowChildLink, WorkflowTaskScope } from '../src/workflow/task-scope.js'
import { createHelmx } from '../../hub/src/app.js'
import { makeConversationSummary, waitFor } from './helpers/plugin-test-env.js'
import { makeFakeHost } from './helpers/workflow-dsl-harness.js'
import { openTestService, makeWorkflowServiceHost, readRunDetail, writeRunDetail } from './helpers/workflow-plugin-host-harness.js'

const makeConv = (id: number, parent?: number): ConversationSummary =>
  makeConversationSummary({ id, ...(parent !== undefined ? { parentConversationId: parent } : {}) })
const META = (name: string) => `export const meta = { name: "${name}", description: "test" }\n`
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

let fixture: ReturnType<typeof workflowPluginFixture>
beforeEach((t) => { fixture = workflowPluginFixture(t, 'helmx-wf-shard-') })

const runWf = (host: PluginHost, name: string, body: string, opts: { conversationId?: number; wait?: boolean } = {}) =>
  host.invokeAction(
    'builtin:workflow',
    'run',
    { ...(opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}), script: `${META(name)}${body}`, ...(opts.wait ? { wait: true } : {}) },
    opts.conversationId !== undefined ? { conversationId: opts.conversationId } : undefined,
  ) as Promise<{ run: WorkflowRunSummary }>

const readShard = (host: PluginHost, convId: number) =>
  host.getPublicSessionDoc('builtin:workflow', 'runs', convId).value as { runs: WorkflowRunSummary[] }
const readBadges = (host: PluginHost) =>
  host.getPublicDoc('builtin:workflow', 'run-badges').value as { byConversation: Record<string, Record<string, unknown>> }
const sessionDocEvents = () =>
  fixture.backend.events.filter((e) => e.type === 'plugin.session_doc.updated')
    .map((e) => e.payload as { doc: { name: string; conversationId: number } })
    .filter(e => e.doc.name === 'runs')
const badgeDocEvents = () =>
  fixture.backend.events.filter((e) => e.type === 'plugin.doc.updated' && (e.payload as { doc: { name: string } }).doc.name === 'run-badges')

function projectionConversations(conversations: ConversationSummary[]) {
  const byId = new Map(conversations.map(conversation => [conversation.id, conversation]))
  return {
    visitChildren(visit: (child: ConversationSummary) => void) { byId.forEach(visit) },
    getConversation(id: number) {
      const conversation = byId.get(id)
      if (!conversation) throw new HelmxError('not_found', `会话 ${id} 不存在`, 404)
      return conversation
    },
  }
}

function makeProjectionHandles() {
  let shard: WorkflowRunSessionDocState | undefined
  let badges: WorkflowLocalizedBadgesDocState = { byConversation: {} }
  const runsDoc = {
    set: (_id: number, v: WorkflowRunSessionDocState) => { shard = v },
    get: () => shard ?? { runs: [] },
    update: () => {}, delete: () => {}, listConversationIds: () => [], flush: async () => {},
  } as unknown as PluginSessionDocHandle<WorkflowRunSessionDocState>
  const badgesDoc = {
    get: () => badges,
    set: (v: WorkflowLocalizedBadgesDocState) => { badges = v },
    update: () => {}, flush: async () => {},
  }
  const scopes = new Map<number, WorkflowTaskScope>()
  const getScope = (id: number) => scopes.get(id) ?? { epoch: 'test-epoch', tasks: 0, links: 0 }
  const taskScopeDoc: PluginSessionDocHandle<WorkflowTaskScope> = {
    get: getScope,
    set: (id, scope) => { scopes.set(id, scope) },
    update: (id, update) => { scopes.set(id, update(getScope(id))) },
    delete: id => { scopes.delete(id) },
    listConversationIds: () => [...scopes.keys()],
    flush: async () => {},
  }
  return { runsDoc, badgesDoc, taskScopeDoc, getShard: () => shard, getBadges: () => badges }
}

test('activityDoc 在运行开始、子会话集合改变和结算时各通知一次，复用成员和普通进度不触发刷新', async () => {
  const backend = fixture.backend
  const children = [11, 11, 12]
  backend.spawnAgent = async request => {
    const id = children.shift()!
    backend.conversations.set(id, makeConv(id, 1))
    request!.onResolved?.({ conversationId: id })
    return 'ok'
  }
  await fixture.withHost(async host => {
    const activity = host.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)[0]!.impl
    const snapshots: Array<number[] | undefined> = []
    const unsubscribe = backend.onEvent('plugin.session_doc.updated', payload => {
      const { doc } = payload as { doc: { pluginId: string; name: string } }
      if (doc.pluginId === 'builtin:workflow' && doc.name === activity.activityDocs[0]) {
        snapshots.push(activity.active(new Set([1]))[0]?.execution.childConversationIds)
      }
    })
    try {
      const before = badgeDocEvents().length
      const { run } = await runWf(host, 'membership', 'await agent("first"); await agent("again"); return await agent("last")', { conversationId: 1, wait: true })
      assert.equal(run.status, 'completed')
      assert.deepEqual(snapshots, [[], [11], [11, 12], undefined])
      assert.equal(badgeDocEvents().length - before, 2)
    } finally {
      unsubscribe()
    }
  })
})

test('工作流独立启停时活动信号跟随子代理，独立运行不影响会话活动', async () => {
  const host = await fixture.open()
  const providers = () => host.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
  await host.disable('builtin:workflow')
  assert.deepEqual(providers(), [])
  await host.enable('builtin:workflow')
  const [activityDoc] = providers()[0]!.impl.activityDocs
  assert.ok(activityDoc)
  const readActivity = () => host.getPublicSessionDoc('builtin:workflow', activityDoc, 1).value
  assert.deepEqual(readActivity(), { rev: 0 })
  const { run } = await runWf(host, 'standalone', 'return 1', { wait: true })
  assert.equal(run.conversationId, undefined)
  assert.deepEqual(readActivity(), { rev: 0 })
  fixture.backend.spawnAgent = async request => {
    fixture.backend.conversations.set(21, makeConv(21, 1))
    request!.onResolved?.({ conversationId: 21 })
    return 'ok'
  }
  await host.invokeAction('builtin:workflow', 'subagent', { conversationId: 1, prompt: 'inspect' })
  await waitFor(() => readShard(host, 1).runs[0]?.status === 'completed')
  assert.deepEqual(readActivity(), { rev: 3 })
  assert.equal(fixture.docs.writes.includes(`builtin:workflow:${activityDoc}`), false)
})

test('任务分片只失效受影响的祖先，精确关联区分同名调用、重绑和删除', async () => {
  const backend = fixture.backend
  const upsert = (conversation: ConversationSummary) => {
    backend.conversations.set(conversation.id, conversation)
    backend.emit('conversation.upsert', { conversation })
  }
  backend.conversations.set(11, makeConv(11, 1))
  backend.conversations.set(21, { ...makeConv(21, 2), parentToolCallId: 'spawn' })
  let epoch: string | undefined
  await fixture.withHost(async host => {
    const scope = (id: number) => host.getPublicSessionDoc('builtin:workflow', 'task-scope', id).value as WorkflowTaskScope
    const links = async () => {
      const result = await host.invokeAction('builtin:workflow', 'child_links', {
        conversationId: 1, pairs: [{ parentConversationId: 11, parentToolCallId: 'spawn' }],
      }) as { links: WorkflowChildLink[]; scope: WorkflowTaskScope }
      assert.deepEqual(result.scope, scope(1))
      return result.links[0]
    }
    const previous = scope(1), other = scope(2)
    epoch = previous.epoch
    assert.deepEqual(await links(), { match: 'none' })
    upsert({ ...backend.conversations.get(21)!, status: 'blocked', pendingAskCount: 1 })
    assert.deepEqual(scope(1), previous)
    assert.equal(scope(2).tasks, other.tasks + 1)
    await runWf(host, 'unrelated-run', 'return 1', { conversationId: 2, wait: true })
    assert.deepEqual(scope(1), previous)

    const child = { ...makeConv(12, 11), parentToolCallId: 'spawn' }
    upsert(child)
    assert.deepEqual(await links(), { match: 'unique', conversationId: 12 })
    assert.deepEqual([scope(1).tasks, scope(1).links, scope(11).tasks], [previous.tasks + 1, previous.links + 1, 1])
    upsert({ ...child, id: 13 })
    assert.deepEqual(await links(), { match: 'multiple' })
    upsert({ ...child, parentToolCallId: 'resume' })
    assert.deepEqual(await links(), { match: 'unique', conversationId: 13 })
    // Moving an intermediate child with no tool call still moves its descendants' links and runs.
    const { run: nested } = await runWf(host, 'nested-run', 'return 1', { conversationId: 11, wait: true })
    const ownsNestedRun = (id: number) => readShard(host, id).runs.some(run => run.id === nested.id)
    assert.equal(ownsNestedRun(1), true)
    const beforeMove = scope(1), beforeMoveTarget = scope(2)
    upsert(makeConv(11, 2))
    assert.equal(scope(1).links, beforeMove.links + 1)
    assert.equal(scope(2).links, beforeMoveTarget.links + 1)
    assert.deepEqual([ownsNestedRun(1), ownsNestedRun(2)], [false, true])
    await assert.rejects(links, (error: unknown) => error instanceof HelmxError && error.code === 'validation_error')
    upsert(makeConv(11))
    assert.equal(scope(2).links, beforeMoveTarget.links + 2)
    assert.equal(ownsNestedRun(2), false)
    upsert(makeConv(11, 1))
    assert.equal(ownsNestedRun(1), true)
    assert.deepEqual(await links(), { match: 'unique', conversationId: 13 })

    const beforeDelete = scope(1)
    backend.conversations.delete(13)
    backend.emit('conversation.deleted', { type: 'conversation.deleted', conversationId: 13 })
    assert.deepEqual(await links(), { match: 'none' })
    assert.deepEqual(scope(1), { ...beforeDelete, tasks: beforeDelete.tasks + 1, links: beforeDelete.links + 1 })
  })
  await fixture.withHost(async host => {
    const next = host.getPublicSessionDoc('builtin:workflow', 'task-scope', 1).value as WorkflowTaskScope
    assert.notEqual(next.epoch, epoch)
    const restored = await host.invokeAction('builtin:workflow', 'child_links', {
      conversationId: 1,
      pairs: [{ parentConversationId: 11, parentToolCallId: 'spawn' }, { parentConversationId: 11, parentToolCallId: 'resume' }],
    }) as { links: WorkflowChildLink[]; scope: WorkflowTaskScope }
    assert.deepEqual(restored, { links: [{ match: 'none' }, { match: 'unique', conversationId: 12 }], scope: next })
  })
})

test('独立运行活动和工具关联按已知 ID 读取，投影只在重建时扫描会话', () => {
  const { runsDoc, badgesDoc, taskScopeDoc } = makeProjectionHandles()
  const carrier = makeConv(2), child = { ...makeConv(3, 2), parentToolCallId: 'spawn' }
  const summaries = new Map([[2, carrier], [3, child]])
  const reads: number[] = []
  let scans = 0
  let signal: WorkflowRunsSignalDocState | undefined
  const projection = createRunsProjection({
    runsDoc, badgesDoc, taskScopeDoc,
    runsSignalDoc: { get: () => { throw new Error('unused') }, set: value => { signal = value }, update: () => {}, flush: async () => {} },
    listRuns: () => [{ id: 'wf_independent', name: 'independent', status: 'running', kind: 'workflow', createdAt: 1, updatedAt: 1,
      carrierConversationId: 2, nodes: [{ id: 'agent', kind: 'agent', status: 'running', conversationId: 3 }],
    }],
    taskNodes: run => run.nodes,
    visitChildren(visit) { scans++; summaries.forEach(visit) },
    getConversation(id) {
      reads.push(id)
      const summary = summaries.get(id)
      if (!summary) throw new HelmxError('not_found', `会话 ${id} 不存在`, 404)
      return summary
    },
  })
  projection.sync()
  assert.deepEqual([scans, reads.splice(0), signal?.activityItems[0]?.statusTone], [1, [2, 3], 'working'])
  summaries.set(3, { ...child, pendingAskCount: 1 })
  projection.refreshRunsSignal()
  assert.deepEqual([scans, reads.splice(0), signal?.activityItems[0]?.statusTone], [1, [2, 3], 'blocked'])
  assert.deepEqual(projection.childLinks(2, [{ parentConversationId: 2, parentToolCallId: 'spawn' }]).links, [{ match: 'unique', conversationId: 3 }])
  assert.deepEqual([scans, reads.splice(0)], [1, [2]])
  projection.beginStopping()
})

test('延迟投递的运行信号按同一快照过滤，隐藏的活动不占名额，计数覆盖全部可见运行', () => {
  const active = (i: number): WorkflowRunSummary => ({ id: `wf_${i}`, name: `run ${i}`, status: 'running', createdAt: i, updatedAt: i, carrierConversationId: 1 })
  const bound = { ...active(0), conversationId: 1 }
  let signal!: WorkflowRunsSignalDocState
  const projection = createRunsProjection({
    ...makeProjectionHandles(), ...projectionConversations([{ ...makeConv(1), pendingAskCount: 1 }]),
    runsSignalDoc: { get: () => signal, set: value => { signal = value }, update() {}, async flush() {} },
    listRuns: () => [bound, ...Array.from({ length: 101 }, (_, i) => active(i + 1))], taskNodes: run => run.nodes,
  })
  projection.sync()
  const captured = structuredClone(signal)
  projection.upsertRun({ ...bound, status: 'completed' })
  projection.upsertRun({ ...active(51), status: 'completed' })
  const checks: string[] = []
  const view = projection.visibleSignal(captured, id => { checks.push(id); return Number(id.slice(3)) <= 51 })
  assert.deepEqual([view.rev, view.runningCount, view.standaloneRunningCount, view.tone, view.activityItems.length], [captured.rev, 52, 51, 'warn', 50])
  assert.deepEqual(view.activityItems.map(item => item.id), Array.from({ length: 50 }, (_, i) => `wf_${51 - i}`))
  assert.equal(new Set(checks).size, checks.length)
  assert.doesNotMatch(JSON.stringify(view), /wf_101/)
  assert.equal(projection.visibleSignal(signal, () => true).runningCount, 100)
  projection.beginStopping()
})

test('角标按可见运行计算优先级和更新时间，凑满后跳过更早的历史会话', () => {
  const handles = makeProjectionHandles()
  const total = MAX_RUN_BADGE_ENTRIES + 20
  const terminal = (id: number): WorkflowRunSummary => ({ id: `wf_${id}`, name: 'history', status: 'completed', conversationId: id, createdAt: id, updatedAt: id })
  const projection = createRunsProjection({
    ...handles, ...projectionConversations(Array.from({ length: total + 1 }, (_, i) => makeConv(i + 1))),
    listRuns: () => [...Array.from({ length: total }, (_, i) => terminal(i + 1)), { ...terminal(1), id: 'hidden', updatedAt: 999 }], taskNodes: run => run.nodes,
  })
  projection.sync()
  let checks = 0
  const visible = (id: string) => { checks++; return id !== 'hidden' && id !== `wf_${total}` }
  const view = projection.visibleBadges(visible).byConversation
  assert.equal(checks, MAX_RUN_BADGE_ENTRIES + 3)
  assert.equal(Object.keys(view).length, MAX_RUN_BADGE_ENTRIES)
  assert.equal(view['1'], undefined)
  assert.equal(view['20']?.count, 1)
  projection.upsertRun({ ...terminal(21), id: 'extra', status: 'running' })
  projection.upsertRun(terminal(total + 1))
  const next = projection.visibleBadges(visible).byConversation
  assert.deepEqual([next['21']?.count, next['21']?.tone, next[String(total + 1)]?.count], [2, 'accent', 1])
  assert.equal(next['20'], undefined)
  assert.equal(Object.keys(next).length, MAX_RUN_BADGE_ENTRIES)
  const hiddenRunning = projection.visibleBadges(id => visible(id) && id !== 'extra').byConversation
  assert.deepEqual(hiddenRunning['21'], { count: 1, tone: 'neutral' })
  projection.beginStopping()
})

test('任务分页复用小索引，大索引按请求释放，超限保留完整分页与深链', () => {
  const { runsDoc, badgesDoc, taskScopeDoc } = makeProjectionHandles()
  const runs = Array.from({ length: 300 }, (_, i): WorkflowRunSummary => ({
    id: `wf_history_${i}`, name: `run ${i}`, kind: 'workflow', conversationId: 2, status: 'completed', createdAt: i + 1, updatedAt: i + 1,
  }))
  const taskNodeReads: number[] = []
  const projection = createRunsProjection({
    runsDoc, badgesDoc, taskScopeDoc,
    ...projectionConversations([makeConv(1), makeConv(2)]),
    listRuns: () => [{ ...runs[0]!, id: 'wf_small', conversationId: 1 }, ...runs],
    taskNodes(run) { taskNodeReads.push(run.conversationId!); return run.nodes },
  })
  projection.sync()
  projection.taskPage(1, 20)
  projection.taskPage(1, 20)
  assert.deepEqual(taskNodeReads.splice(0), [1])
  const head = projection.taskPage(2, 20, undefined, 'wf_history_0')
  assert.equal(head.total, runs.length)
  assert.equal(head.focusedTask?.runId, 'wf_history_0')
  assert.ok(head.nextCursor)
  const next = projection.taskPage(2, 20, head.nextCursor)
  assert.equal(next.version, head.version)
  assert.equal(next.tasks[0]?.runId, 'wf_history_279')
  assert.deepEqual(taskNodeReads, Array.from({ length: runs.length * 2 }, () => 2))
  projection.beginStopping()
  assert.throws(() => projection.taskPage(1, 20), (error: unknown) => error instanceof HelmxError && error.code === 'workflow_projection_unavailable')
})

test('真实内核全局流不旁路广播 workflow.updated/settled 的完整输出，内部监听器仍收到终态', async () => {
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir: fixture.dataDir, cwd: fixture.dataDir })
  const frames: HelmxEventFrame[] = []
  const settled: unknown[] = []
  const release = app.kernel.events.subscribe((f) => frames.push(f))
  const offSettled = app.kernel.onEvent('workflow.settled', (p) => { settled.push(p) })
  try {
    await app.kernel.plugins.invokeAction('builtin:workflow', 'run', {
      script: `${META('private-output')}return { privateMarker: 'only-session-projection' }`, wait: true,
    }, { conversationId: 1 })
    assert.match(JSON.stringify(app.kernel.plugins.getPublicSessionDoc('builtin:workflow', 'runs', 1).value), /only-session-projection/)
    assert.match(JSON.stringify(settled), /only-session-projection/)
    assert.doesNotMatch(JSON.stringify(frames), /only-session-projection/)
    const updates = frames.filter(f => f.event.type === 'workflow.updated')
    assert.ok(updates.length > 0)
    for (const f of updates) {
      assert.deepEqual(Object.keys((f as { event: { payload: { run: Record<string, unknown> } } }).event.payload.run).sort(), ['conversationId', 'id', 'status'])
    }
    assert.equal(frames.some(f => f.event.type === 'workflow.settled'), false)

    const { run } = await app.kernel.plugins.invokeAction('builtin:workflow', 'run', {
      script: `${META('private-name')}return { notify: true, message: 'private-message' }`, standalone: true, notify: 'always', wait: true,
    }) as { run: WorkflowRunSummary }
    const notices = frames.filter(f => f.event.type === 'notification' && 'tag' in f.event && f.event.tag === `helmx-wf-run-${run.id}`)
    assert.equal(notices.length, 2)
    assert.doesNotMatch(JSON.stringify(notices), /private-name|private-message/)
    const detail = await app.kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId: run.id }) as { run: WorkflowRunSummary }
    assert.deepEqual(detail.run.result, { notify: true, message: 'private-message' })
  } finally {
    release(); offSettled(); await app.close()
  }
})

test('跨会话隔离、瞬态零持久写入、全局角标字段约束、无写放大及命名空间隔离', async () => {
  await fixture.withHost(async (host) => {
    const badgeBefore = badgeDocEvents().length
    const captured = host.listPublicDocs().find(doc => doc.pluginId === 'builtin:workflow' && doc.name === 'run-badges')!
    assert.deepEqual(captured.value, { byConversation: {} })
    await runWf(host, 'conv-one', 'return 1', { conversationId: 1 })
    await runWf(host, 'conv-two', 'return 2', { conversationId: 2 })
    assert.equal(readShard(host, 1).runs.length, 1)
    assert.equal(readShard(host, 2).runs.length, 1)
    assert.equal(readShard(host, 1).runs[0]!.conversationId, 1)
    assert.equal(readShard(host, 2).runs[0]!.conversationId, 2)
    assert.equal(fixture.sessionDocs.writes.length, 0)
    assert.equal(fixture.docs.store.has('builtin:workflow:runs'), false)
    assert.equal(fixture.docs.store.has('builtin:workflow:run-badges'), false)

    await runWf(host, 'badge2', 'return 2', { conversationId: 1 })
    const badges = readBadges(host)
    assert.deepEqual(host.projectPublicDoc(captured).value, badges)
    const entry = badges.byConversation['1']!
    assert.equal(entry['count'], 2)
    for (const key of Object.keys(entry)) assert.ok(['count', 'tone', 'footerText'].includes(key), `unexpected badge key: ${key}`)
    assert.ok(!JSON.stringify(badges).includes('nodes') && !JSON.stringify(badges).includes('output'))

    const stable = await runWf(host, 'stable', 'return 3', { conversationId: 1, wait: true })
    assert.equal(stable.run.status, 'completed')
    const list = vi.spyOn(fixture.backend, 'listConversations'), scan = vi.spyOn(fixture.backend, 'visitConversations')
    const history = await host.invokeAction('builtin:workflow', 'runs', { order: 'display', status: 'completed' }) as { runs: WorkflowRunSummary[] }
    assert.ok(history.runs.some(r => r.id === stable.run.id))
    assert.deepEqual([list.mock.calls.length, scan.mock.calls.length], [0, 0])
    const badgeStable = badgeDocEvents().length
    const shardStable = sessionDocEvents().length
    assert.ok(badgeStable > badgeBefore)
    await host.invokeAction('builtin:workflow', 'abort', { runId: stable.run.id })
    assert.equal(badgeDocEvents().length, badgeStable, '摘要不变不重发角标事件')
    assert.equal(sessionDocEvents().length, shardStable, '值不变不重发会话文档事件')
    assert.equal(fixture.docs.writes.includes('builtin:workflow:run-badges'), false)
    assert.equal(fixture.sessionDocs.writes.length, 0)

    const globalKeys = [...fixture.docs.store.keys()].filter((k) => k.startsWith('builtin:workflow:'))
    assert.deepEqual(globalKeys.filter((k) => !k.endsWith(':records') && !k.endsWith(':subagent-conversations')), [])
    assert.ok(host.getPublicDoc('builtin:workflow', 'run-badges'))
    assert.ok(host.getPublicSessionDoc('builtin:workflow', 'runs', 1))
  })
})

test('删除父会话不重建孤儿 doc、存活无 runs 清空，且重启同持久层恢复分片与角标', async () => {
  let startedId = ''
  let startedStatus = ''
  await fixture.withHost(async (host) => {
    await runWf(host, 'orphan', 'return 1', { conversationId: 2 })
    assert.equal(readShard(host, 2).runs.length, 1)
    fixture.backend.conversations.delete(2)
    assert.throws(() => host.getPublicSessionDoc('builtin:workflow', 'runs', 2), (e: unknown) => e instanceof HelmxError && e.code === 'not_found')
    const started = await runWf(host, 'after-del', 'return 1', { conversationId: 1, wait: true })
    startedId = started.run.id
    startedStatus = started.run.status
    assert.equal(sessionDocEvents().filter((e) => e.doc.conversationId === 2).length, 1)
  })

  // 重启同持久层：恢复分片与角标
  await fixture.withHost(async (host2) => {
    const restored = readShard(host2, 1).runs.find((r) => r.id === startedId)
    assert.equal(restored?.status, startedStatus)
    assert.equal(readBadges(host2).byConversation['1']?.['count'], 1)
  })

  // 清空 KV 后重启：存活会话无 runs 清到空
  fixture.kv.clearNamespace('builtin:workflow', 'runs')
  await fixture.withHost(async (host3) => { assert.deepEqual(readShard(host3, 1).runs, []) })
})

test('祖先聚合：后代 run 进祖先分片保留原始归属、角标一级口径、环/缺父有界完成、删除与 upsert 重投影', async () => {
  fixture.backend.conversations.set(11, makeConv(11, 1))
  fixture.backend.conversations.set(4, makeConv(4, 5))
  fixture.backend.conversations.set(5, makeConv(5, 4))
  fixture.backend.conversations.set(6, makeConv(6, 999))
  await fixture.withHost(async (host) => {
    // Every run is awaited to completion: a settle re-projects the run's ancestor shards and emits
    // their session-doc events, which the event-count windows below must never observe (CI 上偶发 3 !== 2).
    const rootRun = await runWf(host, 'root-run', 'return 1', { conversationId: 1, wait: true })
    const childRun = await runWf(host, 'child-run', 'return 1', { conversationId: 11, wait: true })
    const shard1 = readShard(host, 1)
    assert.equal(shard1.runs.length, 2)
    assert.equal(readShard(host, 11).runs.length, 1)
    assert.equal(shard1.runs.find((r) => r.id === childRun.run.id)?.conversationId, 11)
    assert.equal(shard1.runs.some((r) => r.id === rootRun.run.id), true)
    assert.equal(readShard(host, 2).runs.length, 0)
    const badges = readBadges(host)
    assert.equal(badges.byConversation['1']?.['count'], 1)
    assert.equal(badges.byConversation['11']?.['count'], 1)
    assert.equal(badges.byConversation['2'], undefined)

    // 环与缺父：有界完成且不虚构 999
    await runWf(host, 'cycle-run', 'return 1', { conversationId: 4, wait: true })
    await runWf(host, 'orphan-run', 'return 1', { conversationId: 6, wait: true })
    assert.equal(readShard(host, 4).runs.length, 1)
    assert.equal(readShard(host, 5).runs.length, 1)
    assert.equal(readShard(host, 4).runs[0]!.conversationId, 4)
    assert.equal(readShard(host, 6).runs.length, 1)
    assert.equal(sessionDocEvents().some((e) => e.doc.conversationId === 999), false)

    // 树未变 upsert 不重推事件
    const eventsBefore = sessionDocEvents().filter((e) => e.doc.conversationId === 1).length
    const conv1 = fixture.backend.conversations.get(1)!
    fixture.backend.conversations.set(1, { ...conv1, status: 'working', stateChangeSeq: conv1.stateChangeSeq + 1 })
    fixture.backend.emit('conversation.upsert', { conversation: fixture.backend.conversations.get(1) })
    await tick()
    assert.equal(sessionDocEvents().filter((e) => e.doc.conversationId === 1).length, eventsBefore)

    // 会话删除触发重投影：失去后代 run 且不重建 11
    const events11 = sessionDocEvents().filter((e) => e.doc.conversationId === 11).length
    fixture.backend.conversations.delete(11)
    fixture.backend.emit('conversation.deleted', { type: 'conversation.deleted', conversationId: 11 })
    await tick()
    assert.equal(readShard(host, 1).runs.length, 1)
    assert.equal(sessionDocEvents().filter((e) => e.doc.conversationId === 11).length, events11)

    // 新增后代会话 upsert 后新 run 进根分片
    fixture.backend.conversations.set(12, makeConv(12, 1))
    fixture.backend.emit('conversation.upsert', { conversation: fixture.backend.conversations.get(12) })
    await tick()
    await runWf(host, 'upsert-child', 'return 2', { conversationId: 12, wait: true })
    assert.equal(readShard(host, 1).runs.length, 2)
    assert.equal(readShard(host, 12).runs.length, 1)
  })
})

test('a checkpoint successor ends the old run badge warning and keeps both run records', async () => {
  await fixture.withHost(async (host) => {
    const script = `${META('checkpoint-badge')}if (args.fail) throw new Error('summary failed'); return 1`
    await assert.rejects(() => host.invokeAction('builtin:workflow', 'run', { conversationId: 1, script, args: { fail: true }, wait: true }), /summary failed/)
    const original = readShard(host, 1).runs.find((run) => run.name === 'checkpoint-badge')
    assert.equal(original?.status, 'failed')
    assert.ok(original)
    assert.equal(readBadges(host).byConversation['1']?.['tone'], 'warn')
    const resumed = await host.invokeAction('builtin:workflow', 'run', {
      conversationId: 1, resumeFromRunId: original.id, args: { fail: false }, wait: true,
    }) as { run: WorkflowRunSummary }
    assert.equal(resumed.run.status, 'completed')
    assert.equal(readBadges(host).byConversation['1']?.['tone'], 'neutral')
    const prior = readShard(host, 1).runs.find((run) => run.id === original.id)
    assert.deepEqual([prior?.status, prior?.resumedByRunId], ['failed', resumed.run.id])
  })
})

test('分片瘦身与预览脱敏：剥离大 result、保留 preview，inspect 懒加载原文，跨边界 secret 先脱敏后截断', async () => {
  const bigLine = `first-line-${'x'.repeat(260)}\nsecond-line-hidden`
  await fixture.withHost(async (host) => {
    const { run } = await runWf(host, 'slim-str', `return ${JSON.stringify(bigLine)}`, { conversationId: 1, wait: true })
    const projected = readShard(host, 1).runs.find((r) => r.id === run.id)!
    assert.equal('result' in projected, false)
    assert.equal(projected.hasResult, true)
    assert.equal(projected.resultPreview?.includes('\n'), false)
    assert.equal(projected.resultPreview?.length, 200)
    assert.equal(projected.resultPreview?.includes('second-line-hidden'), false)

    const inspected = (await host.invokeAction('builtin:workflow', 'inspect', { runId: run.id })) as { run: WorkflowRunSummary }
    assert.equal(inspected.run.result, bigLine)
    const listed = ((await host.invokeAction('builtin:workflow', 'runs', { conversationId: 1 })) as { runs: WorkflowRunSummary[] }).runs.find((r) => r.id === run.id)!
    assert.equal(listed.hasResult, true)
    assert.equal(listed.resultPreview?.length, 200)
  })

  for (const [input, expected] of [
    ['## 验收摘要\n\n- **通过**：核心接口已对齐', '通过：核心接口已对齐'],
    ['```json\n{"ok":true}\n```\n\n实质结论行', '实质结论行'],
    ['### 仅标题结果', '仅标题结果'],
    ['```ts\nconst a = 1\n```', 'const a = 1'],
  ] as const) {
    assert.equal(formatResultPreview(input), expected)
  }
  const slimmed = slimNodeForHeader(
    { id: 'n-secret', kind: 'agent', status: 'done', schema: { type: 'object' }, output: `${'a'.repeat(145)} SECRET_TAIL_TOKEN_12345_END` },
    (t) => t.replaceAll('SECRET_TAIL_TOKEN_12345_END', '***'),
  )
  assert.equal('output' in slimmed, false)
  assert.equal('schema' in slimmed, false)
  assert.ok(slimmed.outputPreview !== undefined && slimmed.outputPreview.length <= 160)
  assert.equal(slimmed.outputPreview.includes('SECRET_TAIL'), false)
  assert.ok(slimmed.outputPreview.includes('***'))
})

test('恢复同 ID 节点时保留执行句柄、最新模型和详情终态', async (t) => {
  const records = createMemoryKvStore<RunHeader>()
  const updates: WorkflowRunSummary[] = []
  const handles = makeProjectionHandles()
  const latestModel = 'openai/gpt-5-mini'
  const oldModel = 'openai/gpt-5'
  const resumes: AgentSpawnRequest[] = []
  const host = makeWorkflowServiceHost({
    getConversation: (id) => ({ ...makeConv(id, id === 1 ? undefined : 1), model: latestModel, thinkingLevel: 'off' }),
    async spawnAgent(request) {
      resumes.push(request)
      request.onResolved?.({ conversationId: 103 })
      return 'resumed'
    },
    emitEvent(type, payload) {
      assert.equal(type, 'workflow.updated')
      const { run } = payload as { run: WorkflowRunSummary }
      updates.push(run)
      projection.upsertRun(run)
    },
  })
  const { dataDir } = fixture
  const service = new WorkflowService({ dataDir, kv: records, autoRecoverOnRestart: false, host })
  const projection = createRunsProjection({
    runsDoc: handles.runsDoc, badgesDoc: handles.badgesDoc, taskScopeDoc: handles.taskScopeDoc,
    listRuns: () => service.listRuns(), taskNodes: run => service.taskNodes(run), ...projectionConversations([makeConv(1)]),
  })
  t.onTestFinished(() => service.close())
  const cases: Array<{ id: string; target: AgentExecutionInfo; nodeId: string; write: 'handle' | 'header' | 'detail' | 'restart' }> = [
    { id: 'wf_partial_native', target: { conversationId: 101 }, nodeId: 'local', write: 'handle' },
    { id: 'wf_partial_external', target: { executionId: 'external-1' }, nodeId: 'remote-1', write: 'handle' },
    { id: 'wf_partial_model', target: { conversationId: 103 }, nodeId: 'local', write: 'header' },
    { id: 'wf_partial_terminal', target: { conversationId: 104 }, nodeId: 'local', write: 'detail' },
    { id: 'wf_partial_restart', target: { conversationId: 105 }, nodeId: 'local', write: 'restart' },
  ]
  const output = { text: 'Full output from detail' }
  const schema = { type: 'object' }
  for (const { id, target, nodeId, write } of cases) {
    const effectiveCwd = join(dataDir, id)
    const execution = { ...target, nodeId, effectiveCwd }
    const worktree = { path: effectiveCwd, branch: 'helmx/spawn-test' }
    const node = { id: 'subagent-0', kind: 'agent', status: 'running' as const }
    const older = { model: oldModel, thinkingLevel: 'high' }
    const newer = { model: latestModel }
    const headerFirst = write === 'header' || write === 'restart'
    const restart = write === 'restart'
    const terminal = write === 'detail'
    records.set(id, {
      id, kind: 'subagent', name: id, conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 2,
      snapshotSeq: terminal ? 1 : 2,
      modelSpec: headerFirst ? { model: latestModel } : undefined,
      execution, nodes: [{ ...node, ...execution, worktree, ...(headerFirst ? newer : write === 'detail' ? older : {}), ...(restart ? { attempt: 2 } : {}) }],
    })
    writeRunDetail(dataDir, id, {
      id, snapshotSeq: terminal ? 2 : 1,
      nodes: [{
        ...node, schema, ...(terminal ? { output } : restart ? { attempt: 1 } : {}),
        ...(write === 'handle' ? { nodeId: 'launch-request' } : { ...execution, worktree }),
        ...(terminal ? { ...newer, status: 'done' as const, settledAt: 3, durationMs: 2 } : headerFirst ? older : {}),
      }],
      subagentSpec: write === 'handle' ? undefined : {
        agentId: 'agent-1', requestId: id, prompt: 'continue', model: terminal ? latestModel : oldModel,
        ...(terminal ? {} : { effort: 'high' }),
      },
    })
  }

  const modelRunId = 'wf_partial_model'
  const reattachDir = join(dataDir, 'reattach')
  const reattachKv = createMemoryKvStore<RunHeader>()
  reattachKv.set(modelRunId, records.get(modelRunId)!)
  writeRunDetail(reattachDir, modelRunId, readRunDetail(dataDir, modelRunId))

  await service.init()
  for (const { id, target, nodeId, write } of cases) {
    const effectiveCwd = join(dataDir, id)
    const inspected = service.getRun(id).nodes?.[0]
    const detail = readRunDetail(dataDir, id)
    const persisted = detail.nodes?.[0]
    if (write !== 'handle') {
      assert.equal(detail.snapshotSeq, records.get(id)?.snapshotSeq)
      assert.ok((detail.snapshotSeq ?? 0) > 2)
      assert.deepEqual([detail.subagentSpec?.model, detail.subagentSpec?.effort], [latestModel, undefined])
    }
    const summaryNodes = [
      records.get(id)?.nodes?.[0],
      service.listRuns().find((run) => run.id === id)?.nodes?.[0],
      updates.find((run) => run.id === id)?.nodes?.[0],
      handles.getShard()?.runs.find((run) => run.id === id)?.nodes?.[0],
    ]
    for (const node of [inspected, persisted, ...summaryNodes]) {
      assert.ok(node)
      assert.equal(node.status, write === 'detail' ? 'done' : 'failed')
      assert.equal(node.model, write === 'handle' ? undefined : latestModel)
      assert.equal(node.thinkingLevel, undefined)
      if (write === 'restart') assert.equal(node.attempt, 2)
      if (write === 'detail') assert.deepEqual([node.settledAt, node.durationMs], [3, 2])
      assert.equal(node.conversationId, target.conversationId)
      assert.equal(node.executionId, target.executionId)
      assert.equal(node.nodeId, nodeId)
      assert.equal(node.effectiveCwd, effectiveCwd)
      assert.deepEqual(node.worktree, { path: effectiveCwd, branch: 'helmx/spawn-test' })
    }
    for (const node of [inspected, persisted]) {
      assert.deepEqual(node?.output, write === 'detail' ? output : undefined)
      assert.deepEqual(node?.schema, schema)
    }
    for (const node of summaryNodes) {
      assert.equal(node?.output, undefined)
      assert.equal(node?.schema, undefined)
      assert.equal(node?.outputPreview, write === 'detail' ? JSON.stringify(output) : undefined)
    }
  }

  const resumed = await service.run({ resumeFromRunId: modelRunId })
  assert.equal(await service.wait(resumed.id), 'resumed')
  assert.deepEqual(resumes.map(({ resume, model, effort }) => [resume, model, effort]), [['103', undefined, undefined]])
  const resumedNode = service.getRun(resumed.id).nodes?.[0]
  assert.deepEqual([resumedNode?.model, resumedNode?.thinkingLevel], [latestModel, undefined])

  const reopened = openTestService(t, { dataDir: reattachDir, kv: reattachKv, host: { ...host, emitEvent() {} } })
  await reopened.init()
  assert.equal(await reopened.wait(modelRunId), 'resumed')
  assert.equal(resumes[1]?.reattach?.conversationId, 103)
  const reattached = readRunDetail(reattachDir, modelRunId)
  assert.equal(reattached.snapshotSeq, reattachKv.get(modelRunId)?.snapshotSeq)
  assert.deepEqual([reattached.subagentSpec?.model, reattached.subagentSpec?.effort], [latestModel, undefined])
  assert.deepEqual([reattached.nodes?.[0]?.model, reattached.nodes?.[0]?.thinkingLevel], [latestModel, undefined])
})

test('增量投影 100 条滑窗与 run-badges 上限裁剪：零磁盘重读、保留全部 running 与最新终态', () => {
  let listRunsCalls = 0
  const initialRuns: WorkflowRunSummary[] = [
    { id: 'wf_old_running_1', name: 'old-1', conversationId: 1, status: 'running', createdAt: 1, updatedAt: 1 },
    { id: 'wf_old_running_2', name: 'old-2', conversationId: 1, status: 'running', createdAt: 2, updatedAt: 2 },
    ...Array.from({ length: 108 }, (_, idx): WorkflowRunSummary => {
      const i = idx + 1
      return {
        id: `wf_done_${i}`, name: `done-${i}`, conversationId: 1, status: i === 108 ? 'failed' : 'completed',
        createdAt: 10 + i, updatedAt: 10 + i, result: { idx: i },
        ...(i === 108 ? { error: 'boom', errorCode: 'workflow_failed', resumable: true } : {}),
      }
    }),
  ]
  const h1 = makeProjectionHandles()
  const p1 = createRunsProjection({
    runsDoc: h1.runsDoc, badgesDoc: h1.badgesDoc, taskScopeDoc: h1.taskScopeDoc,
    listRuns: () => { listRunsCalls += 1; return initialRuns },
    taskNodes: (run) => run.nodes,
    ...projectionConversations([makeConv(1)]),
  })
  p1.sync()
  assert.equal(listRunsCalls, 1)
  assert.equal(h1.getShard()!.runs.length, MAX_PROJECTED_RUNS_PER_CONVERSATION)
  assert.equal(h1.getShard()!.runs[0]?.id, 'wf_done_108')
  for (const [id, present] of [['wf_old_running_1', true], ['wf_old_running_2', true], ['wf_done_1', false], ['wf_done_10', false], ['wf_done_11', true]] as const) {
    assert.equal(h1.getShard()!.runs.some((r) => r.id === id), present)
  }
  const firstPage = p1.taskPage(1, 20, undefined, 'wf_done_1')
  assert.deepEqual([firstPage.total, firstPage.tasks.length, firstPage.focusedTask?.runId, firstPage.resumableCount], [110, 22, 'wf_done_1', 1])
  assert.ok(firstPage.nextCursor)
  const pageTwo = p1.taskPage(1, 20, firstPage.nextCursor)
  assert.deepEqual(pageTwo.tasks.map(task => task.runId), Array.from({ length: 20 }, (_, i) => `wf_done_${88 - i}`))
  assert.equal(listRunsCalls, 1)
  assert.equal(h1.getBadges().byConversation['1']?.count, 110)
  assert.deepEqual(h1.getBadges().byConversation['1']?.footerText, { en: '2 running · 1 failed', 'zh-CN': '2 运行中 · 1 失败' })

  p1.upsertRun({ id: 'wf_old_running_1', name: 'old-1', conversationId: 1, status: 'completed', createdAt: 1, updatedAt: 999, result: 'now-settled' })
  assert.equal(listRunsCalls, 1)
  assert.deepEqual(h1.getBadges().byConversation['1']?.footerText, { en: '1 running · 1 failed', 'zh-CN': '1 运行中 · 1 失败' })
  assert.equal(h1.getShard()!.runs.some((r) => r.id === 'wf_old_running_1'), false)
  assert.equal(h1.getShard()!.runs.some((r) => r.id === 'wf_done_10'), true)

  // run-badges 上限裁剪
  const total = MAX_RUN_BADGE_ENTRIES + 12
  const h2 = makeProjectionHandles()
  createRunsProjection({
    runsDoc: h2.runsDoc, badgesDoc: h2.badgesDoc, taskScopeDoc: h2.taskScopeDoc,
    listRuns: () => [
      { id: 'wf_active_running', name: 'active', conversationId: 1, status: 'running', createdAt: 1, updatedAt: 1 },
      ...Array.from({ length: total - 1 }, (_, idx) => ({
        id: `wf_done_${idx + 2}`, name: `d-${idx + 2}`, conversationId: idx + 2, status: 'completed' as const, createdAt: idx + 2, updatedAt: idx + 2,
      })),
    ],
    taskNodes: (run) => run.nodes,
    ...projectionConversations(Array.from({ length: total }, (_, idx) => makeConv(idx + 1))),
  }).sync()
  assert.equal(Object.keys(h2.getBadges().byConversation).length, MAX_RUN_BADGE_ENTRIES)
  assert.equal(h2.getBadges().byConversation['1']?.tone, 'accent')
  assert.equal(h2.getBadges().byConversation['2'], undefined)
  assert.equal(h2.getBadges().byConversation[String(total)]?.tone, 'neutral')
  assert.equal(h2.getBadges().byConversation[String(total)]?.footerText, undefined)
})

test('runs-signal 节流心跳晚于 PluginHost dispose 触发：视为停机且不再续写', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let hostDisposed = false
    let signalWrites = 0
    const runningRun: WorkflowRunSummary = { id: 'wf_sig', name: 'sig', conversationId: 1, status: 'running', createdAt: 1, updatedAt: 1 }
    const h = makeProjectionHandles()
    const projection = createRunsProjection({
      runsDoc: h.runsDoc, badgesDoc: h.badgesDoc, taskScopeDoc: h.taskScopeDoc,
      runsSignalDoc: {
        get: () => { throw new Error('unused') },
        set: () => {
          if (hostDisposed) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409)
          signalWrites += 1
        },
        update: () => {}, flush: async () => {},
      },
      listRuns: () => [runningRun], taskNodes: (run) => run.nodes, ...projectionConversations([makeConv(1)]),
    })
    projection.sync()
    assert.equal(signalWrites, 1)
    projection.upsertRun({ ...runningRun, updatedAt: 2 })
    assert.equal(signalWrites, 1)
    hostDisposed = true
    vi.advanceTimersByTime(1_000)
    assert.equal(signalWrites, 1)
    hostDisposed = false
    projection.upsertRun({ ...runningRun, status: 'completed', updatedAt: 3 })
    projection.markAllStandaloneRunsRead(() => true)
    vi.advanceTimersByTime(5_000)
    assert.equal(signalWrites, 1)
    assert.equal(projection.isStopping(), true)
  } finally {
    vi.useRealTimers()
  }
})

test('conversation.deleted 清理 depth/worktree 绑定与被删会话终态 run 文件，保留存活会话与 active worktree', async () => {
  fixture.backend.conversations.set(21, makeConv(21, 1))
  fixture.backend.conversations.set(31, makeConv(31))
  fixture.sessionDocs.setParsed('builtin:workflow', 'depth', 21, { depth: 1, parentConversationId: 1, maxSubagentDepth: 2, createdAt: 1 })
  fixture.kv.setParsed('builtin:worktree', 'agent-bindings', 'agent-21', { childId: 21, parentConversationId: 1 })
  fixture.kv.setParsed('builtin:worktree', 'agent-bindings', 'agent-keep', { childId: 22, parentConversationId: 1 })
  const wtBase = { nodeId: 'local', repoRoot: '/repo', baseBranch: 'main', baseCommit: 'abc1234', conversationId: 21, createdAt: 1 }
  fixture.kv.setParsed('builtin:worktree', 'worktrees', 'local:/wt/removed-21', { ...wtBase, id: 'local:/wt/removed-21', path: '/wt/removed-21', branch: 'helmx/spawn-21', status: 'removed', removedAt: 2 })
  fixture.kv.setParsed('builtin:worktree', 'worktrees', 'local:/wt/active-21', { ...wtBase, id: 'local:/wt/active-21', path: '/wt/active-21', branch: 'helmx/spawn-active-21', status: 'active' })

  await fixture.withHost(async (host) => {
    const liveDone = await runWf(host, 'keep-live', 'return "keep"', { conversationId: 1, wait: true })
    const doomedDone = await runWf(host, 'purge-del', 'await agent("step-1"); return "gone"', { conversationId: 31, wait: true })
    const doomedHeader = fixture.kv.getParsed<{ journalPath?: string }>('builtin:workflow', 'runs', doomedDone.run.id)
    const doomedDetailPath = join(fixture.dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${doomedDone.run.id}.detail.json`)
    assert.ok(doomedHeader?.journalPath && existsSync(doomedHeader.journalPath))
    assert.ok(existsSync(doomedDetailPath))

    fixture.backend.conversations.delete(21); fixture.sessionDocs.deleteConversation(21)
    fixture.backend.emit('conversation.deleted', { type: 'conversation.deleted', conversationId: 21 })
    fixture.backend.conversations.delete(31)
    fixture.backend.emit('conversation.deleted', { type: 'conversation.deleted', conversationId: 31 })
    await tick(80)

    assert.equal(fixture.sessionDocs.get('builtin:workflow', 'depth', 21), undefined)
    assert.equal(fixture.kv.getParsed('builtin:worktree', 'agent-bindings', 'agent-21'), undefined)
    assert.notEqual(fixture.kv.getParsed('builtin:worktree', 'agent-bindings', 'agent-keep'), undefined)
    assert.deepEqual(fixture.kv.listParsed<{ id: string }>('builtin:worktree', 'worktrees').map((e) => e.value.id), ['local:/wt/active-21'])
    assert.equal(fixture.kv.get('builtin:workflow', 'runs', doomedDone.run.id), undefined)
    assert.equal(existsSync(doomedHeader!.journalPath!), false)
    assert.equal(existsSync(doomedDetailPath), false)
    assert.ok(fixture.kv.get('builtin:workflow', 'runs', liveDone.run.id) !== undefined)
  }, [createWorktreePlugin])
})

function makeFatRun(index: number, status: 'running' | 'completed' | 'failed', nodeCount = 24, progCount = 20): WorkflowRunSummary {
  return {
    id: `wf_budget_${String(index).padStart(3, '0')}`, name: `budget-${index}`, conversationId: 1, status,
    createdAt: 100 + index, updatedAt: 200 + index,
    nodes: Array.from({ length: nodeCount }, (_, i) => ({
      id: `n-${i}`, kind: 'agent' as const, label: `node-${i}`,
      status: i === 0 && status === 'running' ? ('running' as const) : ('done' as const),
      prompt: `P${index}`.repeat(60), outputPreview: 'O'.repeat(60), startedAt: i,
    })),
    progress: Array.from({ length: progCount }, (_, i) => ({ kind: 'log' as const, message: `log-${index}-${i}-${'L'.repeat(80)}`, at: i })),
  }
}

function legacyShardBudget(runs: WorkflowRunSummary[], maxBytes: number): { runs: WorkflowRunSummary[]; json: string } {
  let json = JSON.stringify({ runs })
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return { runs, json }
  const trimmed = [...runs]
  for (let i = trimmed.length - 1; i >= 0 && Buffer.byteLength(json, 'utf8') > maxBytes; i--) {
    if (trimmed[i]!.status !== 'running') { trimmed.splice(i, 1); json = JSON.stringify({ runs: trimmed }) }
  }
  if (Buffer.byteLength(json, 'utf8') <= maxBytes) return { runs: trimmed, json }
  const compact = trimmed.map((r) => ({ ...r }))
  for (let i = compact.length - 1; i >= 0 && Buffer.byteLength(json, 'utf8') > maxBytes; i--) {
    delete compact[i]!.progress
    if (compact[i]!.nodes && compact[i]!.nodes!.length > 16) compact[i]!.nodes = compact[i]!.nodes!.slice(-16)
    json = JSON.stringify({ runs: compact })
  }
  for (let i = compact.length - 1; i >= 0 && Buffer.byteLength(json, 'utf8') > maxBytes; i--) {
    delete compact[i]!.nodes; json = JSON.stringify({ runs: compact })
  }
  while (compact.length > 0 && Buffer.byteLength(json, 'utf8') > maxBytes) { compact.pop(); json = JSON.stringify({ runs: compact }) }
  return { runs: compact, json }
}

test('重启后仍能从压缩历史恢复超过节点摘要上限的子代理分支', async (t) => {
  const kv = createMemoryKvStore<RunHeader>(), dataDir = fixture.dataDir
  const repo = new RunRepository({ dataDir, kv, redact: (value) => value })
  const { kind: _kind, nodes: prefix, ...summary } = makeFatRun(700, 'completed', MAX_HEADER_NODES + 1, 1)
  const nodes = [...prefix!, { id: 'retained-child', kind: 'agent', conversationId: 21, status: 'done' as const }]
  const header: RunHeader = {
    ...summary, phase: 'settled', kind: 'workflow', settledNodeCount: nodes.length, nodes,
    journalPath: join(dataDir, 'runs', 'known.journal'),
  }
  await repo.checkpointRun(header, { id: header.id, nodes })
  await repo.flush()
  const service = openTestService(t, { dataDir, kv })
  const compact = service.listRuns()[0]!
  assert.ok((compact.nodes?.length ?? 0) < nodes.length)
  assert.ok(compact.nodes?.every(node => node.conversationId !== 21))
  const h = makeProjectionHandles()
  const projection = createRunsProjection({
    runsDoc: h.runsDoc, badgesDoc: h.badgesDoc, taskScopeDoc: h.taskScopeDoc,
    listRuns: () => [...service.listRuns(), { id: 'wf_nested', name: 'Nested', kind: 'subagent', conversationId: 21, status: 'running', createdAt: 1, updatedAt: 2,
      nodes: [{ id: 'nested-task', conversationId: 22, kind: 'agent', status: 'running' }],
    }],
    taskNodes: (run) => service.taskNodes(run),
    ...projectionConversations([makeConv(1), makeConv(21, 1), { ...makeConv(22, 21), status: 'blocked', pendingAskCount: 1 }]),
  })
  projection.sync()
  const before = projection.taskPage(1, 20)
  const task = before.tasks[0]!
  assert.equal(task.aggregated.status, 'blocked')
  assert.equal(task.children.find(child => child.conversationId === 21)?.children[0]?.conversationId, 22)

  projection.upsertConversation({ ...makeConv(22, 21), title: '已改名', status: 'blocked', pendingAskCount: 2 })
  assert.deepEqual(projection.taskPage(1, 20).scope, before.scope)
  projection.upsertConversation({ ...makeConv(22, 21), status: 'working', pendingAskCount: 0 })
  const after = projection.taskPage(1, 20)
  assert.equal(after.scope.tasks, before.scope.tasks + 1)
  assert.equal(after.scope.links, before.scope.links)
  assert.equal(after.tasks[0]?.aggregated.status, 'working')
})

test('分片字节预算、节点/进度瘦身、线性序列化复杂度与 DSL timelineCap/actionCap 上限', async () => {
  const giant = makeFatRun(0, 'running', MAX_HEADER_NODES + 80, MAX_HEADER_PROGRESS + 60)
  const slimmed = slimProjectedRun({ ...giant, args: { heavy: giant.result }, liveOutput: 'x'.repeat(100000), argsRedacted: true })
  assert.deepEqual([slimmed.result, slimmed.args, slimmed.liveOutput, slimmed.argsRedacted], [undefined, undefined, undefined, undefined])
  assert.ok((slimmed.nodes?.length ?? 0) <= MAX_HEADER_NODES)
  assert.ok((slimmed.progress?.length ?? 0) <= MAX_HEADER_PROGRESS)
  assert.ok((slimmed.nodes?.[0]?.prompt?.length ?? 0) <= 256)

  const h = makeProjectionHandles()
  createRunsProjection({
    runsDoc: h.runsDoc, badgesDoc: h.badgesDoc, taskScopeDoc: h.taskScopeDoc,
    listRuns: () => Array.from({ length: 100 }, (_, i) => ({ ...giant, id: `wf_huge_${i}`, createdAt: 100 + i, updatedAt: 200 + i })),
    taskNodes: (run) => run.nodes,
    ...projectionConversations([makeConv(1)]),
  }).sync()
  assert.ok(Buffer.byteLength(JSON.stringify(h.getShard()), 'utf8') <= MAX_RUNS_SHARD_BYTES)

  for (const [label, runs, maxBytes] of [
    ['空分片', [], 1024],
    ['预算内', [makeFatRun(0, 'running'), makeFatRun(1, 'completed')], 1 << 20],
    ['全 running', Array.from({ length: 40 }, (_, i) => makeFatRun(i, 'running')), 16 * 1024],
    ['混合终态', Array.from({ length: 40 }, (_, i) => makeFatRun(i, i % 4 === 0 ? 'running' : i % 2 === 0 ? 'failed' : 'completed')), 16 * 1024],
    ['极小预算', Array.from({ length: 12 }, (_, i) => makeFatRun(i, 'running')), 64],
  ] as Array<[string, WorkflowRunSummary[], number]>) {
    const snap = JSON.stringify(runs)
    const actual = enforceRunsShardByteBudget(runs, maxBytes)
    const expected = legacyShardBudget(runs, maxBytes)
    assert.equal(JSON.stringify(runs), snap, `${label}: 不改入参`)
    assert.equal(actual.json, expected.json, `${label}: json 一致`)
    assert.equal(JSON.stringify(actual.runs), JSON.stringify(expected.runs), `${label}: runs 一致`)
    assert.equal(actual.json, JSON.stringify({ runs: actual.runs }))
    assert.ok(Buffer.byteLength(actual.json, 'utf8') <= Math.max(maxBytes, Buffer.byteLength('{"runs":[]}', 'utf8')))
  }

  const runs = Array.from({ length: 60 }, (_, i) => makeFatRun(i, 'running'))
  const totalBytes = runs.reduce((s, r) => s + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0)
  const measure = (fn: () => unknown): number => {
    const orig = JSON.stringify
    let bytes = 0
    ;(JSON as { stringify: typeof JSON.stringify }).stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      const out = orig(...args); if (typeof out === 'string') bytes += out.length; return out
    }) as typeof JSON.stringify
    try { fn() } finally { JSON.stringify = orig }
    return bytes
  }
  const linear = measure(() => enforceRunsShardByteBudget(runs, 8 * 1024))
  const quadratic = measure(() => legacyShardBudget(runs, 8 * 1024))
  assert.ok(quadratic > 10 * totalBytes && linear <= 4 * totalBytes + 4096)

  // DSL timelineCap & actionCap
  let actionCount = 0
  const host = makeFakeHost({ actionHandler: () => ({ ok: true, n: ++actionCount }) })
  const okRes = await runWorkflow({
    runId: 'wf_caps_ok', timelineCap: 10, actionCap: 50, redact: (t) => t, host,
    script: `${META('caps-ok')}for (let i = 0; i < 30; i++) { log('line-' + i); await action('test:noop', { i }); } return 'done'`,
  })
  assert.equal(okRes.status, 'completed')
  assert.equal(actionCount, 30)
  assert.deepEqual(okRes.timeline.map((e) => (e.kind === 'log' ? e.message : '')), Array.from({ length: 10 }, (_, i) => `line-${20 + i}`))

  const exceedRes = await runWorkflow({
    runId: 'wf_caps_exceed', actionCap: 3, redact: (t) => t, host,
    script: `${META('caps-exceed')}for (let i = 0; i < 6; i++) { await action('test:noop', { i }); }`,
  })
  assert.equal(exceedRes.status, 'failed')
  assert.match(exceedRes.error ?? '', /actionCap|exceeded|3/i)
})

test('外部 helmx.conversation-depth 提供方返回非法深度事实时抛 500 subagent_record_invalid', async () => {
  const host = fixture.makeHost()
  let badFact: unknown = { depth: 0 }
  await host.register({
    id: 'test:bad-depth-provider', name: 'bad depth provider',
    definePlugin(ctx) {
      ctx.provide<ConversationDepthCapability>(CONVERSATION_DEPTH_CAPABILITY_ID, {
        depthOf: (id) => (id === 1 ? (badFact as { depth: number; leaf?: boolean }) : undefined),
      })
    },
  })
  await host.register(createWorkflowPlugin())
  for (const invalid of [{ depth: 0 }, { depth: 6 }, { depth: 1.5 }, { depth: 1, leaf: 'yes' }, 'corrupt']) {
    badFact = invalid
    await assert.rejects(
      () => host.invokeAction('builtin:workflow', 'run', { script: `${META('bad-depth')}return 1`, conversationId: 1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'subagent_record_invalid' && err.status === 500,
    )
  }
})
