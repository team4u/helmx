import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { useTempDir } from '@helmx/test-kit/node'
import { assertRejectsCode, deferred, waitFor } from './helpers/plugin-test-env.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability, type WorkflowRunSummary } from '../src/contracts.js'
import { captureRequestMeta, fauxToolMsg, getInputEntries, openSwarmEnv, openSwarmRuntime, setSwarmRoleResponses, swarmGitTemplate } from './helpers/swarm-integration-env.js'

const template = swarmGitTemplate()
const script = 'export const meta = { name: "checks", description: "check" }\nawait sleep(60000)\nreturn args'
const saved = { name: 'checks', args: { one: 1, two: 2 } }
const action = (id: string, input: object) => fauxToolMsg('run_action', { actionId: `builtin:workflow.${id}`, input })
const done = () => fauxAssistantMessage('OK')

test('停用 Collaboration 时编组、子代理、已保存工作流和聊天并行，按实际执行停止', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'parallel-'), template, { fullHub: true })
  const { kernel: { conversations, plugins }, faux } = env
  const release = deferred<void>()
  t.onTestFinished(async () => { release.resolve(); await env.close() })
  await plugins.disable('builtin:collaboration')
  const { id } = await env.createCoord('Main')
  const ctx = { conversationId: id }
  const workflow = (name: string, input: object) => plugins.invokeAction('builtin:workflow', name, input, ctx)
  const active = () => plugins.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
    .flatMap(({ impl }) => impl.active(new Set([id])).map(({ execution }) => execution))
  const send = async (requestId: string) => {
    await conversations.submitInput(id, 'Review', { requestId })
    await env.waitIdle(id)
  }
  await workflow('save', { script })
  await assert.rejects(() => workflow('run', { ...saved, source: { conversationId: id, requestId: 'fake', inputId: 'fake' } }), /additional properties/i)
  let childStarted = false, tools: string[] = []
  setSwarmRoleResponses(faux, {
    other: [fauxToolMsg('swarm_create_group', { title: 'Board' }), async (_ctx, opts) => {
      childStarted = true
      opts?.signal?.addEventListener('abort', () => release.resolve(), { once: true })
      await release.promise
      return fauxAssistantMessage('Research done')
    }],
    coordinator: [
      fauxToolMsg('swarm_dispatch_worker', { name: 'reader', prompt: 'Review', wake: false, isolation: 'worktree' }),
      action('subagent', { prompt: 'Review' }), done(),
      fauxToolMsg('subagent', { prompt: 'Review' }), action('subagent', { prompt: 'Review' }), done(),
      action('run', saved), fauxToolMsg('SubagentWorkflow', { script, args: { two: 2, one: 1 } }),
      action('run_graph', { ...saved, label: 'second copy' }), done(),
      req => { tools = captureRequestMeta(req.messages as never).toolNames; return done() },
      fauxToolMsg('swarm_board_post', { to: ['reader'], kind: 'comment', body: 'Append' }), done(),
      done(), done(), done(),
    ],
  })
  await send('board')
  const board = await env.invoke<Awaited<ReturnType<typeof env.boardStatus>>>('board_status', {}, id)
  const member = board.members[0]!
  assert.deepEqual(board.group.source, { conversationId: id, requestId: 'board', inputId: 'board' })
  assert.deepEqual(member.source, board.group.source)
  assert.equal(active().length, 1)
  await send('research')
  await waitFor(() => childStarted)
  await send('checks')
  await send('chat')
  assert.equal(await conversations.getLastAssistantText(id), 'OK')
  for (const name of ['subagent', 'SubagentWorkflow', 'swarm_dispatch_worker']) assert.ok(tools.includes(name), name)
  await send('follow-up')
  const { posts } = await env.invoke<{ posts: Array<{ body: string; source?: unknown }> }>('board_read', {}, id)
  assert.deepEqual(posts.find(p => p.body === 'Append')?.source, { conversationId: id, requestId: 'follow-up', inputId: 'follow-up' })
  const detail = JSON.stringify((await conversations.getConversationDetail(id, { limit: 100 })).entries)
  for (const marker of ['本次请求已有相同派工', 'duplicate_subagent_call', '相同工作流']) assert.ok(detail.includes(marker), marker)
  assert.deepEqual(active().map(e => e.source?.requestId).sort(), ['board', 'checks', 'checks', 'research'])
  const [first, second] = active().filter(e => e.kind === 'workflow')
  const child = active().find(e => e.kind === 'subagent')!
  await workflow('abort', { runId: first!.id })
  assert.deepEqual(new Set(active().map(e => e.id)), new Set([board.group.id, child.id, second!.id]))
  assert.equal(conversations.getConversation(child.childConversationIds![0]!).status, 'working')
  await workflow('abort', { runId: child.id })
  assert.equal(conversations.getConversation(member.conversationId).completionSeq, 0)
  await assertRejectsCode(() => env.worktreeInvoke('cleanup_worktree', { worktreeId: member.worktreeId, force: true }), 'worktree_in_use')
  await env.closeGroup({ groupId: board.group.id }, id)
  assert.deepEqual(active().map(e => e.id), [second!.id])
  await workflow('abort', { runId: second!.id })
  assert.deepEqual(active(), [])
})

test('会话消息全新重跑使用新来源，异步 run 自然结算只通知一次', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'fresh-run-'), template, { fullHub: true })
  t.onTestFinished(() => env.close())
  const { id } = await env.createCoord('Main')
  const { conversations, plugins } = env.kernel
  const runs = async () => (await plugins.invokeAction('builtin:workflow', 'runs', { conversationId: id }) as { runs: WorkflowRunSummary[] }).runs
  env.faux.setResponses([action('run', { wait: true, script: 'export const meta = { name: "answer", description: "answer" }\nreturn 42' }), done()])
  await conversations.submitInput(id, 'First', { requestId: 'original' })
  await env.waitIdle(id)
  const [first] = await runs()
  assert.equal(first?.source?.requestId, 'original')
  assert.equal(first.status, 'completed', first.error)
  env.faux.setResponses([action('run', { rerunFromRunId: first.id }), done(), done()])
  await conversations.submitInput(id, 'Again', { requestId: 'fresh' })
  const reports = async () => (await getInputEntries(env.kernel, id)).flatMap(e => {
    const meta = (e.data as { meta?: { backgroundRunId?: string } }).meta
    return meta?.backgroundRunId ? [meta.backgroundRunId] : []
  })
  await waitFor(async () => (await reports()).length > 0)
  await env.waitIdle(id)
  const next = (await runs()).find(run => run.id !== first.id)!
  assert.deepEqual(next.source, { conversationId: id, requestId: 'fresh', inputId: 'fresh' })
  assert.equal(next.status, 'completed', next.error)
  assert.deepEqual(await reports(), [next.id])
})

test('两个发起会话用相同消息编号和内容在同一目标派工，归属不串联', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'cross-source-'), template, { fullHub: true })
  t.onTestFinished(() => env.close())
  const { conversations, plugins } = env.kernel
  const target = await env.createCoord('Target')
  const sources = [await env.createCoord('A'), await env.createCoord('B')]
  await plugins.invokeAction('builtin:workflow', 'save', { script }, { conversationId: target.id })
  for (const caller of sources) {
    env.faux.setResponses([action('run', { ...saved, conversationId: target.id }), done()])
    await conversations.submitInput(caller.id, 'Check', { requestId: 'same-id' })
    await env.waitIdle(caller.id)
  }
  const { runs } = await plugins.invokeAction('builtin:workflow', 'runs', { conversationId: target.id }) as { runs: WorkflowRunSummary[] }
  assert.deepEqual(new Set(runs.map(r => r.source?.conversationId)), new Set(sources.map(c => c.id)))
  assert.equal(runs.length, 2)
  for (const run of runs) {
    assert.equal(run.source?.requestId, 'same-id')
    assert.equal(run.conversationId, target.id)
    await plugins.invokeAction('builtin:workflow', 'abort', { runId: run.id })
  }
})

test('相同脚本来自不同消息，重启仍独立可查，晚到结果不串入新请求', async t => {
  const env = await openSwarmEnv(useTempDir(t, 'sources-'), template, { fullHub: true })
  let app = env.kernel, close = env.close
  const release = deferred<void>()
  t.onTestFinished(async () => { release.resolve(); await close() })
  const { id } = await env.createCoord()
  const invoke = (name: string, input: object) => app.plugins.invokeAction('builtin:workflow', name, input, { conversationId: id })
  const runs = async () => (await invoke('runs', {}) as { runs: WorkflowRunSummary[] }).runs
  await invoke('save', { script })
  env.faux.setResponses([fauxToolMsg('SubagentWorkflow', saved), done(), action('run', saved), done()])
  for (const requestId of ['first', 'second']) {
    await app.conversations.submitInput(id, 'Run checks', { requestId })
    await env.waitIdle(id)
  }
  const before = await runs()
  assert.deepEqual(before.map(r => r.source?.requestId).sort(), ['first', 'second'])
  await close()
  const next = await openSwarmRuntime({ dataDir: env.dataDir, cwd: env.repoDir, faux: env.faux, fullHub: true })
  app = next.kernel
  close = next.close
  const after = await runs()
  assert.deepEqual(after.map(r => [r.id, r.source, r.status]), before.map(r => [r.id, r.source, 'running']))
  const old = after.find(r => r.source?.requestId === 'first')!, current = after.find(r => r.source?.requestId === 'second')!
  const entered = deferred<void>()
  env.faux.setResponses([async () => { entered.resolve(); await release.promise; return fauxAssistantMessage('Chat') }, done(), done()])
  await app.conversations.submitInput(id, 'Continue', { requestId: 'new-message' })
  await entered.promise
  await invoke('abort', { runId: old.id })
  release.resolve()
  await app.conversations.waitForIdle(id)
  const notices = (await getInputEntries(app, id)).map(e => e.data as { meta?: { backgroundRunId?: string; report?: { source?: unknown; otherRunningTasks?: unknown[] } } })
    .filter(e => e.meta?.backgroundRunId === old.id)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0]!.meta!.report!.source, old.source)
  assert.deepEqual(notices[0]!.meta!.report!.otherRunningTasks, [])
  assert.equal((await runs()).find(r => r.id === current.id)?.status, 'running')
  await invoke('abort', { runId: current.id })
})
