import assert from 'node:assert/strict'
import { test } from 'vitest'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import type { NotificationEvent } from '@helmx/protocol'
import { AUTOMATION_CAPABILITY_ID, type WorkflowAutomation } from '../src/workflow-automation.js'
import { WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import type { WorkflowRunSummary, WorkflowNotifyPolicy, WorkflowRunsSignalDocState, WorkflowTrigger } from '../src/contracts.js'
import { createTempDir, deferred, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'
import { openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import { readPersistedDetail, readPersistedHeader } from './helpers/workflow-recovery-harness.js'

test.for([
  { label: '默认 autoRecoverOnRestart=true：suspend 挂起落盘 running + phase=suspended', autoRecover: true, expectedStatus: 'running', expectedPhase: 'suspended' },
  { label: 'autoRecoverOnRestart=false 回退：落盘 aborted + phase=settled', autoRecover: false, expectedStatus: 'aborted', expectedPhase: 'settled' },
])('真实 SQLite（$label）与最终投影', async ({ autoRecover, expectedStatus, expectedPhase }, t) => {
  const dataDir = createTempDir(t, 'helmx-workflow-shutdown-')
  const h1 = await openWorkflowRuntime({ t, autoStart: true, dataDir })
  if (!autoRecover) await h1.kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
  const { run } = (await h1.kernel.plugins.invokeAction('builtin:workflow', 'run', {
    conversationId: 1,
    script: 'export const meta = { name: "shutdown-persistence", description: "验证在途任务关闭落盘" }; await new Promise(() => {})',
  })) as { run: WorkflowRunSummary }
  assert.equal(run.status, 'running')
  await h1.close()

  const reopened = await openMinimalRuntime([], { t, dataDir })
  assert.equal(reopened.kernel.plugins.list().some((p) => p.id === 'builtin:workflow'), false)
  const header = readPersistedHeader(reopened.kernel, run.id)
  assert.equal(header.id, run.id)
  assert.equal(header.status, expectedStatus, JSON.stringify(header))
  assert.equal(header.phase, expectedPhase)
  const detail = readPersistedDetail(dataDir, run.id)
  assert.equal(detail.id, run.id)
  assert.ok(typeof detail.script === 'string' && detail.script.includes('shutdown-persistence'))
  await reopened.close()

  // durable: false 契约：runs 与 run-badges 为纯内存瞬态投影，SQLite 零落库、零写放大。
  const db = await openHelmxDatabase(dataDir)
  try {
    assert.equal((await db.db.all('SELECT plugin_id FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?', 'builtin:workflow', 'runs')).length, 0)
    assert.equal((await db.db.all('SELECT value FROM helmx_plugin_docs WHERE plugin_id = ? AND name = ?', '__global', 'builtin:workflow:run-badges')).length, 0)
  } finally {
    await db.close()
  }

  const h2 = await openWorkflowRuntime({ t, autoStart: true, dataDir })
  const proj = h2.kernel.plugins.getPublicSessionDoc('builtin:workflow', 'runs', 1).value as { runs: Array<{ id: string; status: string }> }
  assert.equal(proj.runs.find((item) => item.id === run.id)?.status, expectedStatus)
  const badgeEntry = (h2.kernel.plugins.getPublicDoc('builtin:workflow', 'run-badges').value as { byConversation: Record<string, Record<string, unknown>> }).byConversation['1']
  assert.ok(badgeEntry && badgeEntry['count'] === 1)
  for (const key of Object.keys(badgeEntry)) {
    assert.ok(key === 'count' || key === 'tone' || key === 'footerText', `unexpected badge key ${key}`)
  }
})


test('恢复时才失败的独立运行按启动策略发出一次结算事件、通知和未读', async (t) => {
  const dataDir = createTempDir(t, 'helmx-wf-interrupted-notice-')
  const first = await openWorkflowRuntime({ t, autoStart: true, dataDir, cwd: dataDir })
  const script = `export const meta = { name: 'interrupted', description: 'Recovery notices', runtime: 'node' }
    export default async function () { await new Promise(() => {}) }`
  const start = async (notify: WorkflowNotifyPolicy) => {
    const { run } = await first.kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { script, cwd: dataDir, notify }) as { run: WorkflowRunSummary }
    return run.id
  }
  const always = await start('always'), auto = await start('auto'), silent = await start('never')
  await first.close()
  for (const ids of [[always, auto], []]) {
    const next = await openWorkflowRuntime({ t, dataDir, cwd: dataDir })
    const settled: string[] = [], notices: string[] = []
    next.kernel.onEvent('workflow.settled', value => { settled.push((value as WorkflowRunSummary).id) })
    next.kernel.onEvent('notification', value => {
      const tag = (value as NotificationEvent).tag
      if (tag?.startsWith('helmx-wf-run-')) notices.push(tag)
    })
    await next.kernel.start()
    for (const id of [always, auto, silent]) assert.equal(readPersistedHeader(next.kernel, id).status, 'failed')
    assert.deepEqual(settled.sort(), ids.length ? [always, auto, silent].sort() : [])
    assert.deepEqual(notices.sort(), ids.map(id => `helmx-wf-run-${id}`).sort())
    const signal = next.kernel.plugins.getPublicDoc(WORKFLOW_PLUGIN_ID, 'runs-signal').value as WorkflowRunsSignalDocState
    assert.deepEqual(signal.activityItems.map(item => item.id).sort(), ids.sort())
    await next.close()
  }
})

test('restarts reconcile interrupted automation notices and retry failed emissions', async (t) => {
  const dataDir = createTempDir(t, 'helmx-workflow-notice-recovery-')
  const first = await openWorkflowRuntime({ t, autoStart: true, dataDir })
  const presetId = 'notice-recovery'
  const script = `export const meta = {
    name: 'notice-recovery', description: 'Settlement notice recovery',
    inputSchema: { type: 'object', properties: { webhook: { type: 'object' } } },
  }
  if (args.webhook?.fail) throw new Error('trigger failure')
  return args.webhook`
  const action = (id: string, input: Record<string, unknown>) => first.kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, id, input)
  await action('save', { script })
  const preset = { id: presetId, name: 'Notice recovery', workflowName: presetId, cwd: dataDir }
  await action('preset_save', { ...preset, notify: 'never' })
  const automation = first.kernel.plugins.consumeCapability<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID)[0]!.impl
  const launch = (deliveryId: string, notify: WorkflowNotifyPolicy | undefined, payload: object) => automation.run({
    presetId, fingerprint: automation.bind(presetId, true), payload,
    trigger: { kind: 'webhook', id: 'incoming', rev: 'rev-1', deliveryId }, notify,
  })
  const release = deferred()
  const settled = new Set<string>()
  // Hold the settlement event after its checkpoint and before the notice can be emitted.
  first.kernel.onEvent('workflow.settled', async (payload) => {
    settled.add((payload as WorkflowRunSummary).id)
    await release.promise
  })

  const firstNotices: NotificationEvent[] = []
  const secondNotices: NotificationEvent[] = []
  const thirdNotices: NotificationEvent[] = []
  const noticeTag = (id: string) => `helmx-wf-run-${id}`
  first.kernel.onEvent('notification', (event) => { firstNotices.push(event as NotificationEvent) })
  const [always, failed, proactive, quiet, silent, manual] = await (async () => {
    try {
      const runs = await Promise.all([
        launch('always', 'always', {}),
        launch('failed', 'auto', { fail: true }),
        launch('proactive', 'auto', { notify: true, message: 'Custom reminder' }),
        launch('quiet', 'auto', {}),
        launch('silent', undefined, { notify: true }),
        action('run', { preset: presetId, notify: 'always' }).then(result => (result as { run: WorkflowRunSummary }).run),
      ] as const)
      await waitFor(() => runs.every(({ id }) => settled.has(id)))
      await action('preset_save', { ...preset, notify: 'always', overwrite: true })
      const closing = first.close()
      release.resolve()
      await closing
      return runs
    } finally { release.resolve() }
  })()
  assert.deepEqual(firstNotices.filter(event => event.tag?.startsWith('helmx-wf-run-')).map(event => [event.tag, event.browser]), [
    [noticeTag(manual.id), false],
  ])

  const second = await openWorkflowRuntime({ t, dataDir })
  for (const { id } of [always, failed, proactive, quiet, silent, manual]) {
    const header = readPersistedHeader(second.kernel, id)
    assert.equal(header.phase, 'settled')
    assert.equal(header.status, id === failed.id ? 'failed' : 'completed')
    assert.equal(header.notifiedAt, undefined)
  }
  const emit = second.kernel.emitHostEvent.bind(second.kernel)
  let failedEmissions = 0
  second.kernel.emitHostEvent = (type, payload, options) => {
    if (type === 'notification' && (payload as NotificationEvent).tag === noticeTag(failed.id)) {
      failedEmissions++
      throw new Error('notification emission failed')
    }
    return emit(type, payload, options)
  }
  second.kernel.onEvent('notification', (event) => { secondNotices.push(event as NotificationEvent) })
  const replayedSettlements: unknown[] = []
  second.kernel.onEvent('workflow.settled', (event) => { replayedSettlements.push(event) })
  await second.kernel.start()
  assert.deepEqual(replayedSettlements, [])
  const notices = secondNotices.filter(event => event.tag?.startsWith('helmx-wf-run-'))
  assert.deepEqual(new Set(notices.map(event => event.tag)), new Set([noticeTag(always.id), noticeTag(proactive.id), noticeTag(manual.id)]))
  assert.equal(notices.length, 3)
  assert.equal(notices.find(event => event.tag === noticeTag(proactive.id))?.view, `screen:builtin:workflow/library?run=${proactive.id}`)
  assert.doesNotMatch(JSON.stringify(notices), /Custom reminder|Notice recovery/)
  for (const { id } of [always, proactive, quiet, silent, manual]) assert.equal(typeof readPersistedHeader(second.kernel, id).notifiedAt, 'number')
  assert.equal(failedEmissions, 1)
  assert.equal(readPersistedHeader(second.kernel, failed.id).notifiedAt, undefined)
  await second.close()

  const third = await openWorkflowRuntime({ t, dataDir })
  third.kernel.onEvent('notification', (event) => { thirdNotices.push(event as NotificationEvent) })
  await third.kernel.start()
  assert.deepEqual(thirdNotices.filter(event => event.tag?.startsWith('helmx-wf-run-')).map(event => [event.tag, event.level]), [
    [noticeTag(failed.id), 'error'],
  ])
  assert.equal(typeof readPersistedHeader(third.kernel, failed.id).notifiedAt, 'number')
})


test('automation run returns only after its delivery receipt and source snapshot are durable', async (t) => {
  const dataDir = createTempDir(t, 'helmx-workflow-automation-durable-')
  const first = await openWorkflowRuntime({ t, autoStart: true, dataDir, cwd: dataDir })
  const pluginHost = first.kernel.plugins
  const presetId = 'persist-webhook'
  const script = 'export const meta = { name: "persist-webhook", description: "Durable delivery" }; await new Promise(() => {})'
  await pluginHost.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script })
  await pluginHost.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', { id: presetId, name: 'Durable delivery', workflowName: 'persist-webhook', cwd: dataDir })
  const automation = pluginHost.consumeCapability<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID)[0]!.impl
  const trigger: WorkflowTrigger = { kind: 'webhook', id: 'incoming', rev: 'rev-1', deliveryId: 'a'.repeat(64) }
  const { id } = await automation.run({ presetId, fingerprint: automation.bind(presetId, false), trigger, notify: 'never' })
  const db = await openHelmxDatabase(dataDir)
  try {
    const rows = await db.db.all<{ value_json: string }>(
      'SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?', WORKFLOW_PLUGIN_ID, 'runs', id,
    )
    assert.equal(rows.length, 1)
    assert.deepEqual(JSON.parse(rows[0]!.value_json).trigger, trigger)
    assert.equal(JSON.parse(rows[0]!.value_json).notify, 'never')
    assert.equal(readPersistedDetail(dataDir, id).script, script)
  } finally { await db.close() }
  await first.close()

  const reopened = await openWorkflowRuntime({ t, autoStart: true, dataDir, cwd: dataDir })
  const recovered = reopened.kernel.plugins.consumeCapability<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID)[0]!.impl
  assert.equal(recovered.findDelivery(trigger.id, trigger.rev, trigger.deliveryId, Date.now() - 600_000), id)
  assert.equal(recovered.findDelivery(trigger.id, trigger.rev, trigger.deliveryId, Date.now() + 1), undefined)
})
