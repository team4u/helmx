import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import type { AgentSpawnRequest } from '@helmx/protocol'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { makePluginSeeder, PI_AI_FAUX_URL, pluginsDir } from './helpers/plugin-seeder.js'
import { deferred, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import { inspectRun, makeHoldToolPlugin, readPersistedHeader } from './helpers/workflow-recovery-harness.js'

const seeder = makePluginSeeder(['workflow'])
const open = seeder.openSnippet('openApp', [
  { entry: 'workflow', factory: 'createWorkflowPlugin' },
])

const cases = ['before', 'queued', 'after', 'confirmed', 'reported'].flatMap(point => [false, true].map(forwarded => ({ point, forwarded })))
test.for(cases)('纠偏提交边界 SIGKILL 后仅凭子会话回执恢复原执行（$point，转发 $forwarded）', async ({ point, forwarded }, t) => {
  const root = useTempDir(t, 'wf-guidance-crash-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const { stdout } = await seeder.start(root, 'steer', `
import assert from 'node:assert/strict'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
${open}
const point = ${JSON.stringify(point)}, forwarded = ${forwarded}
const inputId = forwarded ? 'forwarded' : 'update'
const confirmed = point === 'confirmed' || point === 'reported'
const finish = Promise.withResolvers(), reported = Promise.withResolvers()
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider()
const { kernel } = await openApp({ dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider] })
const { conversations, plugins } = kernel
const entered = Promise.withResolvers(), release = Promise.withResolvers(), placed = Promise.withResolvers()
await plugins.register({ id: 'test:hold', name: 'hold', definePlugin(ctx) {
  ctx.tool({ name: 'hold_step', description: 'hold', replay: 'safe', inputSchema: { type: 'object', properties: {} },
    async execute() { entered.resolve(); await release.promise; return 'ok' } })
} })
const start = Promise.withResolvers(), started = Promise.withResolvers()
const amend = Promise.withResolvers(), amended = Promise.withResolvers()
faux.setResponses([
  async () => { start.resolve(); await started.promise; return fauxAssistantMessage('started') },
  fauxAssistantMessage([fauxToolCall('hold_step', {})], { stopReason: 'toolUse' }),
  async () => { amend.resolve(); await amended.promise; return fauxAssistantMessage('updated') },
  async () => { placed.resolve(); await finish.promise; return fauxAssistantMessage('finished') },
  fauxAssistantMessage('reviewed'),
])
await conversations.submitInput(1, 'launch', { requestId: 'launch' })
await start.promise
const { structuredOutput: { runId, execution: { conversationId: childId } } } = await plugins.executeTool(
  'subagent', { prompt: 'first' }, { conversationId: 1, callId: 'launch-task' })
await entered.promise
started.resolve()
await conversations.waitForIdle(1)
await conversations.submitInput(1, 'second', { origin: forwarded ? 'agent' : 'human', requestId: inputId })
await amend.promise
const read = () => JSON.parse(kernel.kvStore.get('builtin:workflow', 'runs', runId).valueJson)
const submit = conversations.submitInputGuarded.bind(conversations)
const pause = Promise.withResolvers()
let requestId, attempts = 0
const concurrent = point === 'queued' && forwarded
conversations.submitInputGuarded = async (...args) => {
  requestId = args[2].requestId
  assert.ok(requestId)
  assert.equal(read().pendingGuidance[0].requestId, requestId)
  assert.equal(read().pendingGuidance[0].inputId, inputId)
  if (concurrent && ++attempts === 1) throw new Error('first admission refused')
  if (point !== 'before') {
    const admission = await submit(...args)
    if (point === 'queued') {
      assert.equal((await conversations.getConversationSubmission(childId, requestId)).status, 'queued')
      if (concurrent) return admission
    } else {
      release.resolve()
      await placed.promise
    }
    if (confirmed) return admission
  }
  pause.resolve()
  return new Promise(() => {})
}
const steer = () => plugins.invokeAction('builtin:workflow', 'steer', { runId, text: 'second' }, { conversationId: 1 }, { surface: 'run_action' })
if (concurrent) {
  const failed = await Promise.allSettled([steer(), steer()])
  assert.equal(attempts, 1)
  assert.ok(failed.every(r => r.status === 'rejected' && r.reason.message.includes('first admission refused')))
  const accepted = await Promise.all([steer(), steer()])
  assert.equal(attempts, 2)
  assert.ok(accepted.every(r => r.steered))
  assert.equal(read().pendingGuidance.length, 1)
} else if (confirmed) await steer()
else await Promise.race([pause.promise, steer().then(() => assert.fail('expected interrupted submission'))])
amended.resolve()
await conversations.waitForIdle(1)
if (point === 'reported') {
  const deliver = conversations.deliverAgentReport.bind(conversations)
  conversations.deliverAgentReport = async (...args) => {
    const result = await deliver(...args)
    if (args[2].meta?.backgroundRunId !== runId) return result
    await conversations.waitForIdle(1)
    reported.resolve()
    return new Promise(() => {})
  }
  finish.resolve()
  await reported.promise
  assert.equal(read().notifiedAt, undefined)
}
await kernel.documentStore.flush()
await kernel.kvStore.flush()
assert.equal(read().guidance?.inputId, confirmed ? inputId : undefined)
assert.equal(read().status, point === 'reported' ? 'completed' : 'running')
await new Promise(resolve => process.stdout.write('SEED=' + JSON.stringify({ runId, childId, requestId }) + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')`, /^SEED=/m, { t, cwd: pluginsDir, env: { HOME: root, HELMX_DATA_DIR: dataDir, HELMX_WATCHDOG_INTERVAL_MS: '0' } })
  const { runId, childId, requestId } = JSON.parse(/^SEED=(.+)$/m.exec(stdout)![1]!)
  const app = await openWorkflowRuntime({ t, dataDir, extraPlugins: [makeHoldToolPlugin('test:hold', 'hold_step')] })
  const { kernel } = app
  const admitted = point !== 'before'
  app.faux.setResponses([fauxAssistantMessage('finished'), fauxAssistantMessage('reviewed')])
  await kernel.start()
  await waitFor(() => !!readPersistedHeader(kernel, runId).notifiedAt, { timeoutMs: 15_000 })
  const header = readPersistedHeader(kernel, runId)
  assert.ok(header.kind === 'subagent')
  assert.equal(header.pendingGuidance, undefined)
  const run = await inspectRun(kernel, runId)
  assert.deepEqual(run.source, { conversationId: 1, inputId: 'launch', requestId: 'launch' })
  assert.equal(run.status, 'completed', run.error)
  assert.equal(run.guidance?.inputId, admitted ? (forwarded ? 'forwarded' : 'update') : undefined)
  const receipt = await kernel.conversations.getConversationSubmission(childId, requestId)
  assert.equal(!!receipt, admitted)
  assert.equal(header.guidanceSubmissionId, receipt?.id)
  const reports = (await kernel.conversations.getConversationDetail(1)).entries.filter(e =>
    e.kind === 'helmx.input' && (e.data as { meta?: { backgroundRunId?: string } }).meta?.backgroundRunId === runId)
  assert.equal(reports.length, 1)
  const { meta } = reports[0]!.data as { meta: { source?: unknown; guidance?: unknown; report: { execution: { conversationId: number } } } }
  assert.deepEqual([meta.source, meta.guidance, meta.report.execution.conversationId], [run.source, run.guidance, childId])
  if (point === 'reported') {
    await kernel.conversations.waitForIdle(1)
    assert.equal(app.faux.state.callCount, 0)
  }
  const activity = kernel.plugins.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
    .find(p => p.pluginId === 'builtin:workflow')!.impl
  const execution = activity.lookup!(1, runId, childId)
  assert.equal(execution?.status, 'completed')
  assert.deepEqual(execution?.source, run.source)
  assert.deepEqual(execution?.guidance, run.guidance)
  assert.equal(run.result, 'finished')
  const inputs = (await kernel.conversations.getConversationDetail(childId)).entries.filter(e => e.kind === 'helmx.input')
  assert.equal(inputs.length, 1 + Number(admitted))
})

test.for(['callback', 'report', 'node'])('续接后旧执行的迟到事件不能夺回归属或唤醒父会话（%s）', async (mode, t) => {
  const entered = deferred<void>(), release = deferred<void>()
  let old: AgentSpawnRequest['onResolved']
  const { kernel, faux } = await openWorkflowRuntime({ t, autoStart: true, extraPlugins: [{
    id: 'test:late-result', definePlugin(ctx) {
      ctx.hook.onAgentSpawn(async (req, next) => {
        old ??= req.onResolved
        await next(req)
      }, { priority: 100 })
      ctx.hook.onInput(async ({ input }) => {
        if (mode === 'report' && input.meta?.backgroundRunId) { entered.resolve(); await release.promise }
      })
    },
  }] })
  t.onTestFinished(() => release.resolve())
  faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second'), fauxAssistantMessage('parent')])
  const start = (input: object) => kernel.plugins.invokeAction('builtin:workflow', 'subagent', input, { conversationId: 1 }) as
    Promise<{ runId: string; execution: { conversationId: number } }>
  let child = 0, firstId: string
  if (mode === 'node') {
    const { summary } = await kernel.plugins.invokeAction('builtin:workflow', 'run_graph', {
      script: 'export const meta = { name: "late-node", description: "test" }\nawait agent("first"); await sleep(60000)', background: true,
    }, { conversationId: 1 }) as { summary: { id: string } }
    firstId = summary.id
    await waitFor(async () => {
      const node = (await inspectRun(kernel, firstId)).nodes?.[0]
      if (node?.status === 'done') child = node.conversationId ?? 0
      return child > 0
    })
  } else {
    const first = await start({ prompt: 'first', background: mode === 'report' })
    firstId = first.runId
    if (mode === 'report') await entered.promise
    child = first.execution.conversationId
  }
  const second = await start({ prompt: 'second', resume: String(child), background: mode !== 'report' })
  if (mode !== 'report') old!({ conversationId: child })
  release.resolve()
  const expected = mode === 'report' ? firstId : second.runId
  await waitFor(() => !!readPersistedHeader(kernel, expected).notifiedAt)
  await kernel.conversations.waitForIdle(1)
  if (mode === 'node') await kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: firstId })
  assert.equal(kernel.conversations.getConversation(1).completionSeq, mode === 'report' ? 0 : 1)
})

test('旧结算投递失败后子会话已被续接，重启只确认旧记录，不唤醒父会话', async t => {
  const dataDir = useTempDir(t, 'wf-replaced-child-')
  const first = await openWorkflowRuntime({ t, dataDir, autoStart: true })
  const { kernel, faux } = first
  const failed = deferred<void>()
  kernel.conversations.deliverAgentReport = async () => {
    failed.resolve()
    throw new Error('delivery interrupted')
  }
  faux.setResponses([fauxAssistantMessage('first result'), fauxAssistantMessage('updated result')])
  const start = (input: object) => kernel.plugins.invokeAction('builtin:workflow', 'subagent', input, { conversationId: 1 }) as
    Promise<{ runId: string; execution: { conversationId: number }; result?: string }>
  const previous = await start({ prompt: 'first' })
  await failed.promise
  const child = previous.execution.conversationId
  const next = await start({ prompt: 'new requirement', resume: String(child), background: false })
  assert.equal(next.execution.conversationId, child)
  assert.equal(next.result, 'updated result')
  assert.equal(readPersistedHeader(kernel, previous.runId).notifiedAt, undefined)
  await first.close()

  const second = await openWorkflowRuntime({ t, dataDir, autoStart: true })
  assert.ok(readPersistedHeader(second.kernel, previous.runId).notifiedAt)
  assert.equal(second.kernel.conversations.getConversation(1).completionSeq, 0)
  assert.equal(second.faux.state.callCount, 0)
  assert.equal((await inspectRun(second.kernel, previous.runId)).result, 'first result')
})
