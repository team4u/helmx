import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createWorkflowPlugin, WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import type { WorkflowDateRule, WorkflowPreset, WorkflowRunSummary } from '../src/contracts.js'
import { materializeWorkflowDateRules } from '../src/workflow/date-rules.js'
import { readJournal } from '../src/workflow/dsl/index.js'
import { createMemoryKvStore, WorkflowService, type RunHeader } from '../src/workflow/runs/index.js'
import {
  MemoryDocStore, MemoryKvStore, MemorySessionDocStore, assertRejectsCode, createTempDir, waitFor,
} from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, WorkflowPluginBackendStub } from './helpers/workflow-plugin-host-harness.js'

const dateField = { type: 'string', format: 'date' }
const rangeSchema = {
  type: 'object',
  properties: {
    start: dateField,
    range: { type: 'object', required: ['to/~'], properties: { 'to/~': dateField, note: { type: 'string' } } },
    extraStart: dateField,
    extraEnd: dateField,
    tag: { type: 'string', default: 'default-tag' },
    rows: { type: 'array', items: { type: 'object', properties: { date: dateField } } },
  },
  required: ['start', 'range'],
}
const workflowName = 'date-window'
const meta = { name: workflowName, description: 'Echo the resolved date range', inputSchema: rangeSchema }
const workflowScript = (inputSchema: Record<string, unknown> = rangeSchema, body = 'return args') =>
  `export const meta = ${JSON.stringify({ ...meta, inputSchema })}\n${body}`
const script = workflowScript()
const schemaWithNewDefault = {
  ...rangeSchema,
  properties: { ...rangeSchema.properties, newInput: { type: 'boolean', default: true } },
}
const today: WorkflowDateRule = { preset: 'today', timezone: 'UTC', start: '/start', end: '/range/to~1~0' }
const firstDay = '2024-12-31'
const fixedArgs = { start: '2001-01-01', range: { 'to/~': '2001-01-05', note: 'kept' } }
const effectiveArgs = (start: string, end = start) => ({ start, range: { 'to/~': end }, tag: 'default-tag' })

function mockClock(t: TestContext, instant: string) {
  const systemTime = Date.now.bind(Date)
  const clock = vi.spyOn(Date, 'now')
  const set = (value: string) => {
    const offset = Date.parse(value) - systemTime()
    clock.mockImplementation(() => systemTime() + offset)
  }
  set(instant)
  t.onTestFinished(() => { clock.mockRestore() })
  return set
}

test.each([
  ['today', 'America/Los_Angeles', '2025-01-01T01:00:00Z', '2024-12-31', '2024-12-31'],
  ['yesterday', 'PRC', '2024-12-31T17:00:00Z', '2024-12-31', '2024-12-31'],
  ['thisWeek', 'UTC', '2025-01-01T12:00:00Z', '2024-12-30', '2025-01-05'],
  ['lastWeek', 'UTC', '2025-01-06T00:00:00Z', '2024-12-30', '2025-01-05'],
  ['thisMonth', 'Asia/Shanghai', '2024-02-29T15:59:00Z', '2024-02-01', '2024-02-29'],
  ['lastMonth', 'UTC', '2025-01-01T00:00:00Z', '2024-12-01', '2024-12-31'],
  ['lastNDays', 'America/New_York', '2025-03-10T04:30:00Z', '2025-03-08', '2025-03-10', 3],
  ['lastNDays', 'America/New_York', '2025-11-03T04:30:00Z', '2025-11-02', '2025-11-02', 1],
] as const)('%s in %s at %s resolves to inclusive calendar dates', (preset, timezone, instant, start, end, days?) => {
  const dateRules = [{ ...today, preset, timezone, ...(days === undefined ? {} : { days }) }]
  assert.deepEqual(materializeWorkflowDateRules({ dateRules, schema: rangeSchema, args: undefined, explicitArgs: undefined, now: Date.parse(instant) }), {
    start, range: { 'to/~': end },
  })
})

test('materializing a date through a default object preserves its other properties', async (t) => {
  mockClock(t, '2024-12-31T12:00:00Z')
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-object-default-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  const schema = { ...rangeSchema, properties: { ...rangeSchema.properties, range: { ...rangeSchema.properties.range,
    default: { 'to/~': '2000-01-01', note: 'default note' },
  } } }
  const run = await service.run({ script: workflowScript(schema), dateRules: [today] })
  assert.deepEqual(await service.wait(run.id), { ...effectiveArgs(firstDay), range: { 'to/~': firstDay, note: 'default note' } })
})

test('preset saves unexpanded rules, projects them from KV and validates health against the current schema', async (t) => {
  mockClock(t, '2024-12-31T12:00:00Z')
  const dataDir = createTempDir(t, 'helmx-wf-date-preset-')
  const presetsKv = createMemoryKvStore<WorkflowPreset>()
  const host = makeWorkflowServiceHost()
  const first = new WorkflowService({ dataDir, host, presetsKv })
  t.onTestFinished(() => first.close())
  await first.save({ script })
  const storedArgs = { range: { note: 'kept' } }
  const { preset } = await first.savePreset({ name: '日期规则', workflowName, args: storedArgs, dateRules: [today] })
  assert.deepEqual([preset.health.status, presetsKv.get(preset.id)?.args, presetsKv.get(preset.id)?.dateRules], ['ok', storedArgs, [today]])
  await first.close()

  const service = new WorkflowService({ dataDir, host, presetsKv })
  t.onTestFinished(() => service.close())
  const [listed] = service.listPresets()
  assert.deepEqual([listed?.dateRules, service.getPreset(preset.id).dateRules], [[today], [today]])

  const run = await service.run({ preset: preset.id })
  const expected = { ...effectiveArgs(firstDay), range: { 'to/~': firstDay, note: 'kept' } }
  assert.deepEqual(await service.wait(run.id), expected)
  assert.deepEqual(service.getRun(run.id).args, expected)
  const cloned = await service.savePreset({ name: '日期快照', fromRunId: run.id })
  assert.deepEqual([cloned.preset.args, cloned.preset.dateRules], [expected, undefined])

  const changed = workflowScript({
    ...rangeSchema,
    properties: {
      ...rangeSchema.properties,
      range: { ...rangeSchema.properties.range, properties: { 'to/~': { type: 'string' } } },
    },
  })
  await service.save({ script: changed, overwrite: true })
  const health = service.getPreset(preset.id).health
  assert.equal(health.status, 'invalid_args')
  assert.match(health.message ?? '', /format "date"/)
  await assertRejectsCode(() => service.savePreset({ name: '不合法', workflowName, args: storedArgs, dateRules: [today] }), 'validation_error', 400, /format "date"/)
})

test('launch replaces a preset rule group or overrides both inherited endpoints atomically', async (t) => {
  mockClock(t, '2024-12-31T12:00:00Z')
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-overrides-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  await service.save({ script })
  const extraRule: WorkflowDateRule = { ...today, start: '/extraStart', end: '/extraEnd' }
  await service.savePreset({ id: 'relative', name: '规则', workflowName, dateRules: [today, extraRule] })
  await service.savePreset({ id: 'fixed', name: '固定', workflowName, args: fixedArgs })

  const inheritedOverride = await service.run({ preset: 'relative', args: JSON.stringify(fixedArgs) })
  assert.deepEqual(await service.wait(inheritedOverride.id), { ...fixedArgs, tag: 'default-tag', extraStart: firstDay, extraEnd: firstDay })
  await assertRejectsCode(() => service.run({ preset: 'relative', args: { start: firstDay } }), 'validation_error', 400, /Override both/)
  const emptied = await service.run({ preset: 'relative', dateRules: [], args: fixedArgs })
  assert.deepEqual(await service.wait(emptied.id), { ...fixedArgs, tag: 'default-tag' })
  const replaced = await service.run({ preset: 'relative', dateRules: [{ ...today, preset: 'yesterday' }] })
  assert.deepEqual(await service.wait(replaced.id), effectiveArgs('2024-12-30'))
  const replacedFixed = await service.run({ preset: 'fixed', dateRules: [today] })
  assert.deepEqual(await service.wait(replacedFixed.id), { ...effectiveArgs(firstDay), range: { 'to/~': firstDay, note: 'kept' } })
  await assertRejectsCode(() => service.run({ preset: 'fixed', dateRules: [today], args: fixedArgs }), 'validation_error', 400, /Explicit args conflict/)
  await assertRejectsCode(() => service.savePreset({ name: '冲突', workflowName, dateRules: [today], args: fixedArgs }), 'validation_error', 400, /Explicit args conflict/)
})

test('switching a preset branch discards inherited dates and rejects explicit incompatible rules', async (t) => {
  const schema = { type: 'object', properties: { mode: { type: 'string', enum: ['auto', 'manual'] }, start: dateField, end: dateField },
    // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
    if: { properties: { mode: { const: 'manual' } }, required: ['mode'] }, then: { required: ['start', 'end'] },
    else: { properties: { start: false, end: false } } }
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-condition-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  await service.save({ script: workflowScript(schema) })
  const dateRules: WorkflowDateRule[] = [{ ...today, end: '/end' }]
  await service.savePreset({ id: 'calendar', name: 'Calendar', workflowName, dateRules, args: { mode: 'manual' } })
  const run = await service.run({ preset: 'calendar', args: { mode: 'auto' } })
  assert.deepEqual(await service.wait(run.id), { mode: 'auto' })
  await assertRejectsCode(() => service.run({ preset: 'calendar', dateRules, args: { mode: 'auto' } }), 'validation_error', 400, /unavailable for the selected option/)
})

test('all date rules use the same timestamp recorded for the launch', async (t) => {
  let tick = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => Date.UTC(2025, 0, ++tick, 1))
  t.onTestFinished(() => { clock.mockRestore() })
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-clock-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  const run = await service.run({ script, dateRules: [today, { ...today, timezone: 'US/Pacific', start: '/extraStart', end: '/extraEnd' }] })
  const utcDate = new Date(run.createdAt).toISOString().slice(0, 10)
  const pacificDate = new Date(run.createdAt - 86_400_000).toISOString().slice(0, 10)
  assert.deepEqual(await service.wait(run.id), { ...effectiveArgs(utcDate), extraStart: pacificDate, extraEnd: pacificDate })
})

test('invalid rule definitions fail before execution', async (t) => {
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-invalid-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  const invalidRules: Array<[WorkflowDateRule[], RegExp]> = [
    [[{ ...today, timezone: 'Mars/Olympus' }], /IANA time zone/],
    [[{ ...today, timezone: '+01:00' }], /IANA time zone/],
    [[{ ...today, timezone: 'PST' }], /IANA time zone/],
    [[{ ...today, end: '/rows/0/date' }], /fixed object property/],
    [[{ ...today, end: '/root~2key' }], /Invalid workflow dateRules/],
    [[{ ...today, end: '/__proto__/date' }], /valid JSON Pointer/],
    [[{ ...today, end: '/tag' }], /format "date"/],
    [[{ ...today, end: '/start' }], /used more than once/],
    [[today, { ...today, end: '/extraEnd' }], /used more than once/],
    [[{ ...today, preset: 'lastNDays' }], /days is required/],
    [[{ ...today, preset: 'lastNDays', days: 1.5 }], /Invalid workflow dateRules/],
    [[{ ...today, days: 1 }], /days is required/],
  ]
  for (const [dateRules, error] of invalidRules) {
    await assertRejectsCode(() => service.run({ script, dateRules }), 'validation_error', 400, error)
  }
  await assertRejectsCode(() => service.run({ script, dateRules: [today], args: { range: null } }), 'validation_error', 400, /non-object argument/)
  await assertRejectsCode(() => service.run({ script: 'export const meta = { name: "no-schema", description: "No input schema" }\nreturn args', dateRules: [today] }), 'validation_error', 400, /fixed object property/)
  assert.deepEqual(service.listRuns(), [])
})

test('date rules pass through preset_save, run, run_graph and target-native execution', async (t) => {
  mockClock(t, '2024-12-31T12:00:00Z')
  const dataDir = createTempDir(t, 'helmx-wf-date-entrypoints-')
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: new WorkflowPluginBackendStub(),
    docs: new MemoryDocStore(), sessionDocs: new MemorySessionDocStore(), kv: new MemoryKvStore(),
  })
  await host.register(createWorkflowPlugin())
  t.onTestFinished(() => host.dispose())
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script })
  await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_save', { id: 'relative', name: '规则', workflowName, dateRules: [today] })
  const { presets } = await host.invokeAction(WORKFLOW_PLUGIN_ID, 'preset_list', {}) as { presets: WorkflowPreset[] }
  assert.deepEqual(presets[0]?.dateRules, [today])
  const { run } = await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run', { preset: 'relative', wait: true }) as { run: WorkflowRunSummary }
  assert.deepEqual(run.result, effectiveArgs(firstDay))
  const { summary } = await host.invokeAction(WORKFLOW_PLUGIN_ID, 'run_graph', { name: workflowName, dateRules: [today], conversationId: 1, background: false }) as { summary: WorkflowRunSummary }
  assert.deepEqual(summary.result, run.result)

  const service = new WorkflowService({ dataDir, host: makeWorkflowServiceHost({ executionEnv: (_nodeId, cwd) => new NodeExecutionEnv({ cwd }) }) })
  t.onTestFinished(() => service.close())
  const nodeScript = `export const meta = ${JSON.stringify({ ...meta, runtime: 'node' })}\nexport default async function ({ args }) { return args }`
  const nativeRun = await service.run({ script: nodeScript, cwd: dataDir, dateRules: [today] })
  assert.deepEqual(await service.wait(nativeRun.id), run.args)
})

test('rerun and resume preserve resolved dates and missing defaults while accepting explicit args replacements', async (t) => {
  const setClock = mockClock(t, '2024-12-31T12:00:00Z')
  const service = new WorkflowService({ dataDir: createTempDir(t, 'helmx-wf-date-replay-'), host: makeWorkflowServiceHost() })
  t.onTestFinished(() => service.close())
  await service.save({ script })
  const first = await service.run({ name: workflowName, dateRules: [today] })
  const snapshot = await service.wait(first.id)
  assert.deepEqual(snapshot, effectiveArgs(firstDay))

  setClock('2025-01-03T12:00:00Z')
  const latest = workflowScript({
    ...schemaWithNewDefault,
    properties: { ...schemaWithNewDefault.properties, tag: { type: 'string', default: 'changed' } },
  })
  await service.save({ script: latest, overwrite: true })
  const rerun = await service.run({ rerunFromRunId: first.id })
  assert.deepEqual(await service.wait(rerun.id), snapshot)
  assert.deepEqual(service.getRun(rerun.id).args, snapshot)
  const resumed = await service.run({ resumeFromRunId: first.id })
  assert.deepEqual(await service.wait(resumed.id), snapshot)
  assert.deepEqual(service.getRun(resumed.id).args, snapshot)
  const override = await service.run({ resumeFromRunId: resumed.id, args: fixedArgs })
  assert.deepEqual(await service.wait(override.id), { ...fixedArgs, tag: 'changed', newInput: true })
  await assertRejectsCode(() => service.run({ rerunFromRunId: first.id, dateRules: [today] }), 'validation_error', 400, /dateRules/)
  await assertRejectsCode(() => service.run({ resumeFromRunId: first.id, dateRules: [] }), 'validation_error', 400, /dateRules/)
})

test('restart reattaches a suspended run with its recorded calendar dates and args', async (t) => {
  const setClock = mockClock(t, '2024-12-31T12:00:00Z')
  const dataDir = createTempDir(t, 'helmx-wf-date-reattach-')
  const kv = createMemoryKvStore<RunHeader>()
  const options = { dataDir, kv, host: makeWorkflowServiceHost(), autoRecoverOnRestart: true }
  const service = new WorkflowService(options)
  t.onTestFinished(() => service.close())
  const sleepAndReturn = 'await sleep(60000)\nreturn args'
  await service.save({ script: workflowScript(rangeSchema, sleepAndReturn) })
  const first = await service.run({ name: workflowName, dateRules: [today] })
  const header = service.findRunHeader(first.id)
  assert.ok(header?.kind === 'workflow')
  await waitFor(() => readJournal(header.journalPath).entries.some((entry) => entry.type === 'sleep_started'))
  await service.suspend()
  assert.equal(service.findRunHeader(first.id)?.phase, 'suspended')
  await service.save({ script: workflowScript(schemaWithNewDefault, sleepAndReturn), overwrite: true })

  setClock('2025-01-03T12:00:00Z')
  const restarted = new WorkflowService(options)
  t.onTestFinished(() => restarted.close())
  await restarted.init()
  assert.deepEqual(await restarted.wait(first.id), effectiveArgs(firstDay))
  assert.deepEqual(restarted.getRun(first.id).args, effectiveArgs(firstDay))
})
