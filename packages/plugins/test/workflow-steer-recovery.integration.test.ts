import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createCollaborationPlugin } from '../src/collaboration.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { makePluginSeeder, PI_AI_FAUX_URL, pluginsDir } from './helpers/plugin-seeder.js'
import { useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import { inspectRun, makeHoldToolPlugin, readPersistedHeader } from './helpers/workflow-recovery-harness.js'

const seeder = makePluginSeeder(['workflow', 'collaboration'])
const open = seeder.openSnippet('openApp', [
  { entry: 'workflow', factory: 'createWorkflowPlugin' },
  { entry: 'collaboration', factory: 'createCollaborationPlugin' },
])

test.for(['before', 'queued', 'after', 'confirmed'] as const)('纠偏提交边界 SIGKILL 后仅凭子会话回执恢复原执行（%s）', async (point, t) => {
  const root = useTempDir(t, 'wf-guidance-crash-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const { stdout } = await seeder.start(root, 'steer', `
import assert from 'node:assert/strict'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
${open}
const point = ${JSON.stringify(point)}
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider()
const { kernel } = await openApp({ dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider] })
const { conversations, plugins } = kernel
const entered = Promise.withResolvers(), release = Promise.withResolvers(), placed = Promise.withResolvers()
await plugins.register({ id: 'test:hold', name: 'hold', definePlugin(ctx) {
  ctx.tool({ name: 'hold_step', description: 'hold', replay: 'safe', inputSchema: { type: 'object', properties: {} },
    async execute() { entered.resolve(); await release.promise; return 'ok' } })
} })
const work = (name, input) => plugins.invokeAction('builtin:collaboration', name, input, { conversationId: 1 })
const { workId } = await work('work_create', { title: 'review', text: 'first', requestId: 'initial' })
const start = Promise.withResolvers(), started = Promise.withResolvers()
const amend = Promise.withResolvers(), amended = Promise.withResolvers()
faux.setResponses([
  async () => { start.resolve(); await started.promise; return fauxAssistantMessage('started') },
  fauxAssistantMessage([fauxToolCall('hold_step', {})], { stopReason: 'toolUse' }),
  async () => { amend.resolve(); await amended.promise; return fauxAssistantMessage('updated') },
  async () => { placed.resolve(); return new Promise(() => {}) },
])
await conversations.submitInput(1, 'launch', { requestId: 'launch' })
await start.promise
const { structuredOutput: { runId, execution: { conversationId: childId } } } = await plugins.executeTool(
  'subagent', { prompt: 'first', workId }, { conversationId: 1, callId: 'launch-task' })
await entered.promise
started.resolve()
await conversations.waitForIdle(1)
await work('work_update', { workId, operation: 'amend', text: 'second', requestId: 'update', expectedRevision: 1, expectedOwnerVersion: 0 })
await amend.promise
const read = () => JSON.parse(kernel.kvStore.get('builtin:workflow', 'runs', runId).valueJson)
const submit = conversations.submitInputGuarded.bind(conversations)
const pause = Promise.withResolvers()
let requestId
conversations.submitInputGuarded = async (...args) => {
  requestId = args[2].requestId
  assert.ok(requestId)
  assert.equal(read().pendingGuidance[0].requestId, requestId)
  assert.equal(read().pendingGuidance[0].revision, 2)
  if (point !== 'before') {
    const admission = await submit(...args)
    if (point === 'queued') {
      assert.equal((await conversations.getConversationSubmission(childId, requestId)).status, 'queued')
    } else {
      release.resolve()
      await placed.promise
    }
    if (point === 'confirmed') return admission
  }
  pause.resolve()
  return new Promise(() => {})
}
const steer = plugins.executeTool('workflow_steer', { runId, text: 'second' }, { conversationId: 1, callId: 'steer' })
if (point === 'confirmed') await steer
else await Promise.race([pause.promise, steer.then(() => assert.fail('expected interrupted submission'))])
amended.resolve()
await conversations.waitForIdle(1)
await kernel.documentStore.flush()
await kernel.kvStore.flush()
assert.equal(read().guidance?.revision, point === 'confirmed' ? 2 : undefined)
assert.equal(read().status, 'running')
await new Promise(resolve => process.stdout.write('SEED=' + JSON.stringify({ runId, childId, workId, requestId }) + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')`, /^SEED=/m, { t, cwd: pluginsDir, env: { HOME: root, HELMX_DATA_DIR: dataDir, HELMX_WATCHDOG_INTERVAL_MS: '0' } })
  const { runId, childId, workId, requestId } = JSON.parse(/^SEED=(.+)$/m.exec(stdout)![1]!)
  const app = await openWorkflowRuntime({ t, dataDir, extraPlugins: [createCollaborationPlugin(), makeHoldToolPlugin('test:hold', 'hold_step')] })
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
  assert.equal(run.revision, 1)
  assert.equal(run.workId, workId)
  assert.equal(run.status, admitted ? 'completed' : 'failed', run.error)
  assert.equal(run.guidance?.revision, admitted ? 2 : undefined)
  const receipt = await kernel.conversations.getConversationSubmission(childId, requestId)
  assert.equal(!!receipt, admitted)
  assert.equal(header.guidanceSubmissionId, receipt?.id)
  const reports = (await kernel.conversations.getConversationDetail(1)).entries.filter(e =>
    e.kind === 'helmx.input' && (e.data as { meta?: { backgroundRunId?: string } }).meta?.backgroundRunId === runId)
  assert.equal(reports.length, Number(admitted))
  if (admitted) {
    const activity = kernel.plugins.consumeCapability<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
      .find(p => p.pluginId === 'builtin:workflow')!.impl
    assert.equal(activity.ownsRun!(workId, 1, runId), true)
    assert.equal(activity.ownsRun!(workId, 2, runId), false)
    assert.equal(run.result, 'finished')
    const inputs = (await kernel.conversations.getConversationDetail(childId)).entries.filter(e => e.kind === 'helmx.input')
    assert.equal(inputs.length, 2)
  } else assert.equal(run.errorCode, 'work_revision_conflict')
})
