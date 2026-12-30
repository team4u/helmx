import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, type NotificationEvent } from '@helmx/protocol'
import type { WorkflowPreset, WorkflowRunSummary, WorkflowRunsSignalDocState, WorkflowNotifyPolicy, WorkflowTrigger } from '../src/contracts.js'
import { AUTOMATION_CAPABILITY_ID, type WorkflowAutomation } from '../src/workflow-automation.js'
import { WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import { createMemoryKvStore, type RunHeader } from '../src/workflow/runs/index.js'
import { assertRejectsCode, createTempDir, deferred, makeConversationSummary, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, openTestService, readHeader, readRunDetail, runDetailPath, WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'

const presetId = 'automation-preset'
const workflowName = 'automation-test'
const trigger = (overrides: Partial<WorkflowTrigger> = {}): WorkflowTrigger => ({
  kind: 'webhook', id: 'incoming', rev: 'rev-1', deliveryId: 'delivery-1', ...overrides,
})
const fields = {
  mode: { type: 'string', default: 'preset-default' },
  webhook: { type: ['object', 'null'] },
  from: { type: 'string', format: 'date' },
  to: { type: 'string', format: 'date' },
}
const script = (body = 'return args', properties: Record<string, unknown> = fields) => `export const meta = ${JSON.stringify({
  name: workflowName, description: 'Automation test', inputSchema: { type: 'object', properties, additionalProperties: false },
})}\n${body}`
const success = { ok: true, exitCode: 0, output: '', timedOut: false } as const
const isCode = (code: string) => ({ code })

test('binding validates saved sources, preset health, and exclusive request-body injection', async (t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-bind-')
  const service = openTestService(t, { dataDir: cwd })
  const automation = service.automation
  const preset = { id: presetId, name: 'Automation', workflowName, cwd, overwrite: true }
  assert.throws(() => automation.bind(presetId, false), isCode('not_found'))
  await service.save({ script: script() })
  await service.savePreset({ ...preset, confirmBeforeRun: true })
  assert.throws(() => automation.bind(presetId, false), isCode('workflow_confirmation_required'))
  await service.savePreset({ ...preset, cwd: undefined })
  assert.throws(() => automation.bind(presetId, false), /绝对 cwd/)
  await service.savePreset({ ...preset, args: { webhook: null } })
  assert.throws(() => automation.bind(presetId, true), /webhook/)
  await service.savePreset({ ...preset, args: { mode: 'fixed' } })
  const fingerprint = automation.bind(presetId, true)
  const withoutPayload = automation.bind(presetId, false)
  assert.notEqual(fingerprint, withoutPayload)
  assert.equal(automation.bind(presetId, true), fingerprint)
  await assertRejectsCode(() => automation.run({ presetId, fingerprint: withoutPayload, trigger: trigger(), payload: null }), 'validation_error', 400)
  await assertRejectsCode(() => automation.run({ presetId, fingerprint, trigger: trigger({ kind: 'cron' }), payload: {} }), 'validation_error', 400)
  for (const deliveryId of ['', 'x'.repeat(129), 'bad\n']) {
    await assertRejectsCode(() => automation.run({ presetId, fingerprint, trigger: trigger({ deliveryId }) }), 'validation_error', 400)
  }
  await assertRejectsCode(() => automation.run({ presetId, fingerprint, trigger: trigger(), payload: { constructor: 1 } }), 'validation_error', 400, /args.webhook/)
  await assertRejectsCode(() => automation.run({ presetId, fingerprint, trigger: trigger(), payload: false }), 'invalid_webhook_payload', 400)
  assert.deepEqual(service.listRuns(), [])

  const first = await automation.run({ presetId, fingerprint, trigger: trigger(), payload: null })
  const second = await automation.run({ presetId, fingerprint, trigger: trigger({ deliveryId: 'delivery-2' }), payload: { mode: 'untrusted' } })
  assert.deepEqual(await service.wait(first.id), { mode: 'fixed', webhook: null })
  assert.deepEqual(await service.wait(second.id), { mode: 'fixed', webhook: { mode: 'untrusted' } })

  await service.save({ script: script('return args', { mode: { type: 'string' } }), overwrite: true })
  assert.throws(() => automation.bind(presetId, true), /webhook/)
  await assert.rejects(automation.run({ presetId, fingerprint, trigger: trigger(), payload: {} }), isCode('workflow_binding_changed'))
  await service.save({ script: script('return args', { mode: { type: 'number' } }), overwrite: true })
  assert.throws(() => automation.bind(presetId, false), /inputSchema/)
  writeFileSync(join(cwd, 'workflows', `${workflowName}.js`), script('return )'))
  assert.throws(() => automation.bind(presetId, false), /syntax error/)
  service.delete(workflowName)
  assert.throws(() => automation.bind(presetId, false), isCode('not_found'))
})

test('signed inputs cannot replace date rules or load mutable nested scripts', async (t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-input-boundary-')
  const service = openTestService(t, { dataDir: cwd })
  const { automation } = service
  const preset = { id: presetId, name: 'Automation', workflowName, cwd, overwrite: true }
  await service.save({ script: script('return args', { ...fields, webhook: { type: 'object', properties: { from: fields.from, to: fields.to } } }) })
  await service.savePreset({ ...preset, dateRules: [{ preset: 'today', timezone: 'UTC', start: '/webhook/from', end: '/webhook/to' }] })
  assert.throws(() => automation.bind(presetId, true), /webhook 参数不能同时由预设日期规则写入/)
  await service.save({ script: 'export const meta = { name: "nested", description: "Mutable child" }\nreturn 42' })
  await service.save({ script: script('return await workflow("nested")'), overwrite: true })
  await service.savePreset(preset)
  const manual = await service.run({ preset: presetId })
  assert.equal(await service.wait(manual.id), 42)
  const run = await automation.run({ presetId, fingerprint: automation.bind(presetId, false), trigger: trigger() })
  await service.wait(run.id)
  assert.match(service.getRun(run.id).error ?? '', /must inline nested workflows/)

  const inline = JSON.stringify('export const meta = { name: "nested", description: "Inline child" }\nreturn 43')
  await service.save({ script: script(`return await workflow({ script: ${inline} })`), overwrite: true })
  const inlined = await automation.run({ presetId, fingerprint: automation.bind(presetId, false), trigger: trigger({ deliveryId: 'inline' }) })
  assert.equal(await service.wait(inlined.id), 43)
})

test.for([false, true])('deleting a carrier keeps its standalone webhook receipt (orphaned at startup: %s)', async (orphaned, t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-carrier-delete-')
  const kv = createMemoryKvStore<RunHeader>()
  const carrier = makeConversationSummary({ id: 99, cwd, ownedBy: 'helmx' })
  let carrierAlive = true
  const host = makeWorkflowServiceHost({
    createConversation: async () => carrier,
    getConversation: () => {
      if (!carrierAlive) throw new HelmxError('not_found', 'carrier was deleted', 404)
      return carrier
    },
    spawnAgent: async () => 'done',
  })
  const service = openTestService(t, { dataDir: cwd, kv, host })
  await service.save({ script: script('return await agent("step")') })
  await service.savePreset({ id: presetId, name: 'Automation', workflowName, cwd })
  const source = trigger()
  const { id } = await service.automation.run({ presetId, fingerprint: service.automation.bind(presetId, false), trigger: source })
  assert.equal(await service.wait(id), 'done')
  assert.equal(service.getRun(id).carrierConversationId, carrier.id)
  carrierAlive = false
  if (!orphaned) await service.purgeDeletedConversation(carrier.id)
  await service.close()

  const reopened = openTestService(t, { dataDir: cwd, kv, host })
  await reopened.init()
  await reopened.reconcile()
  assert.equal(reopened.automation.findDelivery(source.id, source.rev, source.deliveryId, 0), id)
  const retained = reopened.getRun(id)
  assert.equal(retained.carrierConversationId, undefined)
  assert.equal(retained.result, 'done')
})

test('launch rechecks source, preset args and effective target after asynchronous profile resolution', async (t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-toctou-')
  let checkProfile = () => Promise.resolve(true)
  const service = openTestService(t, { dataDir: cwd, host: makeWorkflowServiceHost({ hasProfile: () => checkProfile() }) })
  const preset = { id: presetId, name: 'Automation', workflowName, cwd, overwrite: true }
  await service.save({ script: script() })
  await service.savePreset(preset)

  for (const change of [
    () => service.save({ script: script('return 2'), overwrite: true }),
    () => service.savePreset({ ...preset, args: { mode: 'edited' } }),
    () => service.savePreset({ ...preset, cwd: join(cwd, 'changed') }),
  ]) {
    const fingerprint = service.automation.bind(presetId, false)
    const entered = deferred()
    const release = deferred<boolean>()
    checkProfile = () => { entered.resolve(); return release.promise }
    const started = service.automation.run({ presetId, fingerprint, trigger: trigger({ kind: 'cron' }) })
    await entered.promise
    try { await change() } finally { release.resolve(true) }
    await assert.rejects(started, isCode('workflow_binding_changed'))
  }
  assert.deepEqual(service.listRuns(), [])
})

test('durable delivery receipt is invisible before flush and a failed admission runs no effects before retry', async (t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-accept-')
  const stored = createMemoryKvStore<RunHeader>()
  const entered = deferred()
  const release = deferred()
  let effects = 0
  const kv = { ...stored, async flush() {
    if (stored.list().items.length === 1) {
      entered.resolve()
      await release.promise
      throw new Error('admission flush failed')
    }
  } }
  const service = openTestService(t, { dataDir: cwd, kv, host: makeWorkflowServiceHost({ execEnv: async () => { effects++; return success } }) })
  await service.save({ script: script('await action("env.exec", { command: "effect" }); throw new Error("accepted failure")') })
  await service.savePreset({ id: presetId, name: 'Automation', workflowName, cwd })
  const source = trigger()
  const request = { presetId, fingerprint: service.automation.bind(presetId, false), trigger: source }
  const found = (since = 0) => service.automation.findDelivery(source.id, source.rev, source.deliveryId, since)
  const launch = service.automation.run(request)
  await entered.promise
  assert.equal(found(), undefined)
  assert.equal(effects, 0)
  release.resolve()
  await assert.rejects(launch, /admission flush failed/)
  assert.deepEqual(stored.list().items, [])
  assert.equal(effects, 0)
  assert.equal(found(), undefined)

  kv.flush = async () => {}
  const { id } = await service.automation.run(request)
  const header = readHeader(stored, id)
  assert.equal(found(header.createdAt), id)
  assert.equal(found(header.createdAt + 1), undefined)
  assert.deepEqual(service.getRun(id).trigger, source)
  await service.wait(id)
  assert.equal(service.getRun(id).status, 'failed')
  const reopened = openTestService(t, { dataDir: cwd, kv })
  await reopened.init()
  assert.equal(reopened.automation.findDelivery(source.id, source.rev, source.deliveryId, 0), id)
  assert.equal(reopened.automation.findDelivery(source.id, 'rev-2', source.deliveryId, 0), undefined)
  assert.equal(reopened.automation.findDelivery(source.id, source.rev, 'other', 0), undefined)
  assert.equal(effects, 1)
})

test.for([false, true])('cron startup recovery preserves origin, date arguments and source snapshot (missing snapshot: %s)', async (missingSnapshot, t) => {
  const cwd = createTempDir(t, 'helmx-wf-automation-recovery-')
  const kv = createMemoryKvStore<RunHeader>()
  const presetsKv = createMemoryKvStore<WorkflowPreset>()
  const source = trigger({ kind: 'cron', id: 'nightly' })
  const original = script('await new Promise(() => {}); return args')
  const service = openTestService(t, { dataDir: cwd, kv, presetsKv })
  await service.save({ script: original })
  await service.savePreset({ id: presetId, name: 'Automation', workflowName, cwd,
    dateRules: [{ preset: 'today', timezone: 'UTC', start: '/from', end: '/to' }],
  })
  const fingerprint = service.automation.bind(presetId, false)
  const { id } = await service.automation.run({ presetId, fingerprint, trigger: source })
  assert.equal(service.automation.activeCron('nightly'), id)
  assert.equal(service.automation.activeCron('other'), undefined)
  const date = new Date(readHeader(kv, id).createdAt).toISOString().slice(0, 10)
  assert.deepEqual(readRunDetail(cwd, id).args, { mode: 'preset-default', from: date, to: date })
  await service.suspend()
  assert.equal(readHeader(kv, id).phase, 'suspended')
  assert.equal(readRunDetail(cwd, id).script, original)
  if (missingSnapshot) rmSync(runDetailPath(cwd, id))
  const settled: WorkflowRunSummary[] = []
  const reopened = openTestService(t, { dataDir: cwd, kv, presetsKv, host: makeWorkflowServiceHost({ onRunSettled: (run) => { settled.push(run) } }) })
  await reopened.save({ script: script('return "new source"'), overwrite: true })
  assert.equal(reopened.automation.activeCron('nightly'), id)
  await reopened.init()
  if (missingSnapshot) {
    assert.equal(reopened.getRun(id).errorCode, 'missing_script_source')
    assert.equal(reopened.automation.activeCron('nightly'), undefined)
    assert.deepEqual(settled.map(run => [run.id, run.status, run.trigger]), [[id, 'failed', source]])
  } else {
    assert.equal(reopened.automation.activeCron('nightly'), id)
    assert.deepEqual(reopened.getRun(id).trigger, source)
    assert.deepEqual(reopened.getRun(id).args, { mode: 'preset-default', from: date, to: date })
    await reopened.abort(id)
    await reopened.wait(id)
    assert.equal(reopened.getRun(id).status, 'aborted')
    assert.equal(reopened.automation.activeCron('nightly'), undefined)
  }
})

test('plugin publishes only an internal launch capability and tracks concurrent deliveries, filters, notices and unread activity', async (t) => {
  const bothExecuting = deferred()
  const release = deferred()
  const backend = new WorkflowPluginBackendStub({ initialConversations: [] })
  backend.skills.ensureSkill = async () => {}
  backend.profiles.get = async (id) => ({ id, name: id })
  const coordinates: unknown[] = []
  backend.execEnv = async (req) => {
    coordinates.push([req?.nodeId, req?.cwd])
    if (coordinates.length === 2) bothExecuting.resolve()
    await release.promise
    return success
  }
  const fixture = workflowPluginFixture(t, 'helmx-wf-automation-plugin-', backend)
  const host = await fixture.open()
  await host.start()
  const automation = host.consumeCapability<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID)[0]!.impl
  const action = (id: string, input: Record<string, unknown>) => host.invokeAction(WORKFLOW_PLUGIN_ID, id, input)
  const notices = (id: string) => backend.events.filter(event => event.type === 'notification')
    .map(event => event.payload as NotificationEvent).filter(notice => notice.tag === `helmx-wf-run-${id}`)
  const inspect = async (runId: string) => ((await action('inspect', { runId })) as { run: WorkflowRunSummary }).run
  const list = async (query: Record<string, unknown>) => (await action('runs', query)) as { runs: WorkflowRunSummary[]; nextCursor?: string }
  const launch = (source: WorkflowTrigger, payload?: unknown, notify?: WorkflowNotifyPolicy) => automation.run({ presetId, fingerprint: automation.bind(presetId, payload !== undefined), trigger: source, payload, notify })
  await action('save', { script: script(`
    await action('env.exec', { command: 'held effect' })
    if (args.webhook?.fail) throw new Error('test failure')
    return args.webhook
  `) })
  await action('preset_save', { id: presetId, name: 'Automation', workflowName, cwd: fixture.dataDir })
  await assert.rejects(action('run', { preset: presetId, trigger: trigger() }), isCode('validation_error'))

  const quietSource = trigger()
  const alertSource = trigger({ deliveryId: 'delivery-2' })
  const [quiet, alert] = await Promise.all([
    launch(quietSource, null), launch(alertSource, { notify: true, message: 'Custom message\nsecond line' }),
  ])
  try {
    await bothExecuting.promise
    assert.deepEqual(coordinates, [['local', fixture.dataDir], ['local', fixture.dataDir]])
    assert.deepEqual(notices(quiet.id), [])
    assert.deepEqual(notices(alert.id), [])
    assert.equal(automation.activeCron(quietSource.id), undefined)
    const byKind = await list({ triggerKind: 'webhook', triggerId: quietSource.id, limit: 1 })
    assert.ok(byKind.nextCursor)
    assert.equal(byKind.runs[0]?.trigger?.kind, 'webhook')
    assert.deepEqual((await list({ triggerKind: 'cron', triggerId: quietSource.id })).runs, [])
    await assert.rejects(list({ triggerKind: 'cron', triggerId: quietSource.id, limit: 1, before: byKind.nextCursor }), isCode('validation_error'))
    await assertRejectsCode(() => host.disable(WORKFLOW_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)
  } finally { release.resolve() }

  const failed = await launch(trigger({ deliveryId: 'delivery-3' }), { fail: true })
  const mutedFailure = await launch(trigger({ deliveryId: 'delivery-4' }), { fail: true }, 'never')
  const always = await launch(trigger({ kind: 'cron' }), undefined, 'always')
  const { run: manual } = (await action('run', { preset: presetId, wait: true })) as { run: WorkflowRunSummary }
  // The final update follows notification delivery, including for silent triggers.
  await waitFor(() => [quiet, alert, failed, mutedFailure, always].every(({ id }) => backend.events.some(event => {
    if (event.type !== 'workflow.updated') return false
    const { run } = event.payload as { run: WorkflowRunSummary }
    return run.id === id && run.status !== 'running'
  })))
  for (const { id } of [alert, failed, always]) assert.equal(notices(id).length, 1)
  assert.equal((await inspect(mutedFailure.id)).status, 'failed')
  assert.deepEqual((await inspect(alert.id)).trigger, alertSource)
  assert.equal((await inspect(quiet.id)).result, null)
  assert.doesNotMatch(JSON.stringify([...notices(alert.id), ...notices(failed.id)]), /Custom message|test failure|Automation/)
  assert.equal(notices(alert.id)[0]?.view, `screen:builtin:workflow/library?run=${alert.id}`)
  assert.deepEqual((await inspect(alert.id)).result, { notify: true, message: 'Custom message\nsecond line' })
  assert.equal(notices(failed.id)[0]?.level, 'error')
  assert.equal(notices(always.id)[0]?.level, 'info')
  assert.deepEqual(notices(quiet.id), [])
  assert.deepEqual(notices(mutedFailure.id), [])
  assert.equal(manual.trigger, undefined)
  assert.equal(notices(manual.id).length, 2)
  const signal = host.getPublicDoc(WORKFLOW_PLUGIN_ID, 'runs-signal').value as WorkflowRunsSignalDocState
  const unread = signal.activityItems.filter(item => item.statusTone === 'done' || item.statusTone === 'failed').map(item => item.id)
  assert.deepEqual(new Set(unread), new Set([alert.id, failed.id, always.id, manual.id]))
  await host.disable(WORKFLOW_PLUGIN_ID)
  assert.deepEqual(host.consumeCapability(AUTOMATION_CAPABILITY_ID), [])
  assert.throws(() => automation.bind(presetId, false), isCode('service_closed'))
})


test('manual silent runs retain results and errors without a launch notice, unread badge or settlement notice', async (t) => {
  const backend = new WorkflowPluginBackendStub({ initialConversations: [] })
  const fixture = workflowPluginFixture(t, 'helmx-wf-manual-notify-', backend)
  const host = await fixture.open()
  await host.start()
  const action = (id: string, input: object) => host.invokeAction(WORKFLOW_PLUGIN_ID, id, input)
  const preset = { id: presetId, name: 'Saved', workflowName, notify: 'never' }
  await action('save', { script: script(`if (args.webhook?.fail) throw new Error('report failed')
    return { notify: true, message: 'Report ready' }`) })
  await action('preset_save', preset)
  for (const invalid of [{ notify: 'inherit' }, { notify: 'never', args: { mode: 42 } }]) {
    await assert.rejects(action('run', { preset: presetId, ...invalid }), isCode('validation_error'))
  }
  await assert.rejects(action('preset_save', { ...preset, notify: 'quiet' }), isCode('validation_error'))
  const start = async (input: object) => ((await action('run', input)) as { run: WorkflowRunSummary }).run
  const silent = await start({ preset: presetId, wait: true })
  const failure = await start({ name: workflowName, notify: 'never', args: { webhook: { fail: true } } })
  await waitFor(() => backend.events.some(e => e.type === 'workflow.settled' && (e.payload as WorkflowRunSummary).id === failure.id))
  const failed = ((await action('inspect', { runId: failure.id })) as { run: WorkflowRunSummary }).run
  assert.equal(failed.status, 'failed')
  assert.match(failed.error ?? '', /report failed/)
  assert.deepEqual(silent.result, { notify: true, message: 'Report ready' })
  const once = await start({ preset: presetId, wait: true, notify: 'auto' })
  const notices = backend.events.filter(e => e.type === 'notification').map(e => e.payload as NotificationEvent)
  assert.deepEqual(notices.map(n => n.tag), [`helmx-wf-run-${once.id}`])
  assert.doesNotMatch(JSON.stringify(notices), /Report ready|Saved/)
  assert.deepEqual(once.result, silent.result)
  const signal = host.getPublicDoc(WORKFLOW_PLUGIN_ID, 'runs-signal').value as WorkflowRunsSignalDocState
  assert.deepEqual(signal.activityItems.map(item => item.id), [once.id])
})

test('never mutes settlement while an automated carrier can still request approval', async (t) => {
  const awaiting = deferred()
  const finish = deferred<string>()
  const backend = new WorkflowPluginBackendStub({ initialConversations: [] })
  backend.skills.ensureSkill = async () => {}
  backend.profiles.get = async id => ({ id, name: id })
  backend.createConversation = async (init) => {
    const carrier = makeConversationSummary({ id: 99, nodeId: init?.nodeId, cwd: init?.cwd, profileId: init?.profileId })
    backend.conversations.set(carrier.id, carrier)
    return carrier
  }
  backend.spawnAgent = async () => { awaiting.resolve(); return finish.promise }
  const fixture = workflowPluginFixture(t, 'helmx-wf-automation-approval-', backend)
  const host = await fixture.open()
  await host.start()
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: script('return await agent("approval needed")') })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', { id: presetId, name: 'Automation', workflowName, cwd: fixture.dataDir })
  const automation = host.consumeCapability<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID)[0]!.impl
  const { id } = await automation.run({ presetId, fingerprint: automation.bind(presetId, false), trigger: trigger(), notify: 'never' })
  const notifications = () => backend.events.filter(event => event.type === 'notification').map(event => event.payload as NotificationEvent)
  try {
    await awaiting.promise
    backend.emit('ask.upsert', { id: 'ask-1', conversationId: 99, status: 'pending', title: 'Approve this run' })
    await waitFor(() => notifications().some(notice => notice.tag === `helmx-wf-run-${id}`))
  } finally { finish.resolve('done') }
  await waitFor(() => backend.events.some(event => event.type === 'workflow.settled' && (event.payload as WorkflowRunSummary).id === id))
  assert.deepEqual(notifications().map(notice => [notice.level, notice.view]), [['warning', `screen:builtin:workflow/library?run=${id}`]])
  assert.doesNotMatch(JSON.stringify(notifications()), /Approve this run|Automation/)
})
