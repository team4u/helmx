/** builtin:workflow 工作流库 client 测试（纯解析/表单模型 + WorkflowLibraryScreen DOM 全链路）。 */
import { workflowReference } from '../src/workflow/reference-model.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { compareRunPagePositions, selectRunPage, workflowRunMatchesQuery, workflowRunPosition } from '../src/workflow/run-pages.js'
import type { WorkflowPresetView, WorkflowRunSummary } from '../src/contracts.js'
import {
  React, act, actClick, actSetValue, actTab, findButtonByText as buttonByText,
  findExactButton as exactButton, flushAct, importWorkflowArgsFormModel,
  importWorkflowParsers, makeConvSummary,
} from './helpers/workflow-client-harness.js'
import { makeScreenProps, clickOverflowMenuItem, makeWfPreset, makeWfRun, loadLibrary, submitRunButton } from './helpers/workflow-library-harness.js'

const e = React.createElement
const { WorkflowLibraryScreen, mountLibrary } = await loadLibrary()
const [p, formModel] = await Promise.all([importWorkflowParsers(), importWorkflowArgsFormModel()])

const RELEASE_INPUT_SCHEMA = {
  type: 'object', required: ['env'],
  properties: { env: { type: 'string', enum: ['staging', 'prod'], description: '发布环境' }, tag: { type: 'string', default: 'v1.0.0', description: '版本标签' }, dryRun: { type: 'boolean', default: false, description: '演练模式' }, retries: { type: 'integer', default: 2 } },
}
const LIST_RAW = {
  workflows: [
    { name: 'release', description: '发布流程：检查并发布', whenToUse: '发版时', updatedAt: 1_700_000_123_456, size: 4096, canRunWithoutArgs: false, phases: [{ title: '检查' }, { title: '发布', detail: '执行发布' }], inputSchema: RELEASE_INPUT_SCHEMA, path: '/data/workflows/release.js' },
    { name: 'audit', canRunWithoutArgs: true, description: '审计流程', updatedAt: 1_700_000_000_000, size: 1024 },
    { name: 'broken', updatedAt: 1, size: 2, metadataError: 'meta.name is required' },
  ],
}
const GET_RESULT = { workflow: { name: 'release', description: '发布流程：检查并发布', updatedAt: 1_700_000_123_456, size: 4096, inputSchema: RELEASE_INPUT_SCHEMA, script: 'export const meta = { name: "release", description: "发布" }\nreturn 1' } }

function singleWorkflowActions(name: string, description: string, inputSchema: Record<string, unknown>, runId: string) {
  const wf = { name, description, updatedAt: 100, size: 512, inputSchema }
  return (_pluginId: string, actionId: string) =>
    actionId === 'list' ? { workflows: [wf] }
    : actionId === 'get' ? { workflow: { ...wf, script: `export const meta = { name: "${name}", description: "${description}" }\nreturn args` } }
    : actionId === 'run' ? { run: makeWfRun(runId, name, { savedName: name, createdAt: 1, updatedAt: 1 }) }
    : undefined
}

async function selectComboboxOption(scope: ParentNode, trigger: HTMLElement, text: string): Promise<void> {
  await actClick(trigger)
  const opt = [...scope.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(opt !== undefined)
  await actClick(opt)
}

const notifyOptions = (scope: ParentNode) => scope.querySelector('[role="tablist"][aria-label="Run notifications"]')
const selectedNotify = (scope: ParentNode) => notifyOptions(scope)?.querySelector('[aria-selected="true"]')?.textContent

function triggerFileInputChange(input: HTMLInputElement, file: { name: string; size: number; text: () => Promise<string> }): Promise<void> {
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))!
  const fakeTarget = { files: [file], value: file.name }
  ;((input as unknown as Record<string, Record<string, unknown>>)[key]!['onChange'] as (ev: { currentTarget: unknown; target: unknown }) => void)({ currentTarget: fakeTarget, target: fakeTarget })
  return new Promise((resolve) => setTimeout(resolve, 20))
}

test('纯逻辑：parseSavedWorkflowList / Detail / RunList / SaveResult / PresetList、筛选与提示词构建', () => {
  const items = p.parseSavedWorkflowList(LIST_RAW)!
  assert.deepEqual([items.length, items[0]!.updatedAt, items[0]!.size, items[0]!.inputSchema !== undefined, items[2]!.metadataError], [3, 1_700_000_123_456, 4096, true, 'meta.name is required'])
  const without = (key: string, extra: Record<string, unknown> = {}) => { const first = { ...(LIST_RAW.workflows[0] as Record<string, unknown>), ...extra }; delete first[key]; return { workflows: [first] } }
  for (const bad of [without('updatedAt'), without('size'), without('updatedAt', { updatedAt: -1 }), without('size', { size: 1.5 }), { workflows: [{ name: 'ok', updatedAt: 1, size: 1 }, 42] }]) assert.equal(p.parseSavedWorkflowList(bad), undefined)

  const detail = p.parseWorkflowDetail(GET_RESULT)!
  assert.ok(detail.name === 'release' && /export const meta/.test(detail.script))
  const entry = LIST_RAW.workflows[0] as Record<string, unknown>
  for (const bad of [{ workflow: entry }, { workflow: { ...entry, script: '' } }, undefined]) assert.equal(p.parseWorkflowDetail(bad), undefined)
  assert.deepEqual([p.filterSavedWorkflows(items, '发版').map((i) => i.name), p.filterSavedWorkflows(items, 'audit').map((i) => i.name)], [['release'], ['audit']])

  const enEdit = p.buildWorkflowEditRequest('release', { description: '发布流程' }, 'en')
  for (const re of [/release/, /`get`/, /`save`/, /Current description: 发布流程/]) assert.match(enEdit, re)
  assert.match(p.buildWorkflowEditRequest('release', { description: '发布流程' }, 'zh-CN'), /当前描述：发布流程/)

  const parsedRuns = p.parseWorkflowRunList({
    runs: [
      { id: 'wf_r1', name: 'release', savedName: 'release', status: 'completed', createdAt: 100, updatedAt: 200, cwd: '/repo/a', result: { ok: true } },
      { id: 'wf_r2', name: 'audit', conversationId: 5, status: 'failed', createdAt: 300, updatedAt: 400, error: 'boom', skillSource: { skillId: 'sec-audit', path: 'workflows/audit.js' } },
    ],
  })!
  assert.equal(parsedRuns.length, 2)
  assert.equal(p.parseWorkflowRunList({ runs: [{ id: '', name: 'x', status: 'running', createdAt: 1, updatedAt: 1 }] }), undefined)
  const runWithExtensions = { id: ' wf ', name: '', status: 'running', createdAt: 1.5, updatedAt: 2, extension: true }
  assert.ok(p.parseWorkflowRunSummary(runWithExtensions) === runWithExtensions)
  for (const [q, exp] of [['/repo/a', ['wf_r1']], ['#5', ['wf_r2']], ['sec-audit/workflows/audit.js', ['wf_r2']]] as const) assert.deepEqual(parsedRuns.filter(run => workflowRunMatchesQuery(run, q)).map(run => run.id), [...exp])

  const saved = p.parseWorkflowSaveResult({ created: true, workflow: { name: 'imported', description: 'Imported flow', updatedAt: 1_700_000_000_000, size: 256 } })!
  assert.deepEqual([saved.created, saved.workflow.name, p.parseWorkflowSaveResult({ created: 'yes', workflow: {} })], [true, 'imported', undefined])
  const promptZh = p.buildDiscussRunPrompt(parsedRuns[0]!, 'zh-CN')
  for (const re of [/wf_r1/, /"ok": true/, /\/repo\/a/]) assert.match(promptZh, re)
  assert.deepEqual(p.buildWorkflowRunTargetOptions([makeConvSummary(1, { title: '旧', updatedAt: 10 }), makeConvSummary(2, { title: '子', parentConversationId: 1, updatedAt: 99 }), makeConvSummary(3, { title: '新', updatedAt: 50 })]).map((o) => o.value), ['3', '1'])

  const presets = p.parseWorkflowPresetList({
    presets: [
      { id: 'preset_a1', name: 'Deploy Staging', workflowName: 'release', nodeId: 'gpu-1', cwd: '/srv/staging', args: { env: 'staging' }, confirmBeforeRun: false, createdAt: 1000, updatedAt: 2000, health: { status: 'ok' }, lastRun: { id: 'wf_1', status: 'completed', createdAt: 1500, updatedAt: 1900 } },
      { id: 'preset_b2', name: 'Prod Cleanup', workflowName: 'audit', createdAt: 1000, updatedAt: 1800, confirmBeforeRun: true, health: { status: 'missing_workflow', message: 'Missing audit' } },
    ],
  })!
  assert.deepEqual([presets.length, presets[0]!.lastRun?.id, presets[1]!.health.status, p.parseWorkflowPresetList({ presets: [{ id: '', name: 'bad' }] })], [2, 'wf_1', 'missing_workflow', undefined])
  const basePreset = { id: 'p', name: 'preset', workflowName: 'release', createdAt: 1, updatedAt: 2 }
  assert.deepEqual(p.parseWorkflowPresetView({ ...basePreset, lastRun: runWithExtensions })?.lastRun, { id: ' wf ', status: 'running', createdAt: 1.5, updatedAt: 2 })
  assert.equal(p.parseWorkflowPresetView({ ...basePreset, lastRun: { ...runWithExtensions, status: 'unknown' } })?.lastRun, undefined)
  assert.deepEqual([p.filterWorkflowPresets(presets, 'gpu-1').map((x) => x.id), p.filterWorkflowPresets(presets, 'cleanup').map((x) => x.id), items.map((it) => p.canQuickRunWorkflow(it))], [['preset_a1'], ['preset_b2'], [false, true, false]])
})

test('args-form-model：基础/富控件/file Schema 提取、编译校验、Form<->JSON 互转与非对象拒绝', () => {
  const { supported, fields } = formModel.extractSchemaFormFields(RELEASE_INPUT_SCHEMA)
  assert.ok(supported)
  assert.deepEqual(fields.map((f) => f.kind), ['enum', 'string', 'boolean', 'integer'])
  const init = formModel.buildInitialFormState(fields)
  const missingReq = formModel.compileFormValuesToArgs(fields, init.values, init.touched, 'en')
  assert.ok(!missingReq.ok && typeof missingReq.fieldErrors['env'] === 'string')
  const valid = formModel.compileFormValuesToArgs(fields, { ...init.values, env: 'opt:1', dryRun: true, retries: '3' }, { ...init.touched, env: true, dryRun: true, retries: true }, 'en')
  assert.ok(valid.ok)
  if (valid.ok) assert.deepEqual(valid.args, { env: 'prod', dryRun: true, retries: 3 })
  assert.equal(formModel.compileFormValuesToArgs(fields, { ...init.values, env: 'opt:0', retries: '1.5' }, { ...init.touched, env: true, retries: true }, 'en').ok, false)
  const back = formModel.hydrateFormValuesFromJson(fields, formModel.serializeFormValuesToJson(fields, { ...init.values, env: 'opt:0', retries: '4' }, { ...init.touched, env: true, retries: true }))
  assert.ok(back.ok && back.values['env'] === 'opt:0' && back.values['retries'] === '4')

  const rich = formModel.extractSchemaFormFields({
    type: 'object', required: ['model'],
    properties: {
      scopes: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, minItems: 1, default: ['test'] },
      paths: { type: 'array', items: { type: 'string' }, default: ['src'] }, workers: { type: 'integer', minimum: 1, maximum: 8 },
      model: { type: 'string', format: 'model' }, node: { type: 'string', format: 'node', default: 'local' },
      profile: { type: 'string', format: 'profile' }, repoDir: { type: 'string', format: 'directory' }, env: { type: 'string', enum: ['dev', 'prod'], default: 'dev' },
    },
  })
  assert.deepEqual(rich.fields.map((f) => f.kind), ['multi-enum', 'string-list', 'integer', 'model', 'node', 'profile', 'directory', 'enum'])
  assert.deepEqual(formModel.toSchemaFieldSpec(rich.fields.find((f) => f.key === 'repoDir')!, undefined, 'gpu-1'), { kind: 'directory', nodeId: 'gpu-1' })
  assert.deepEqual(['node', 'env', 'profile'].map((k) => formModel.allowsUnsetChoice(rich.fields.find((f) => f.key === k)!)), [false, false, true])

  const richInit = formModel.buildInitialFormState(rich.fields)
  assert.deepEqual([richInit.values['scopes'], richInit.values['paths']], [['test'], ['src']])
  const outOfRange = formModel.compileFormValuesToArgs(rich.fields, { ...richInit.values, model: 'openai/gpt-5', workers: '99', scopes: [] }, { ...richInit.touched, model: true, workers: true, scopes: true }, 'en')
  assert.ok(!outOfRange.ok && /between 1 and 8/.test(outOfRange.fieldErrors['workers'] ?? '') && /at least 1/.test(outOfRange.fieldErrors['scopes'] ?? ''))
  const richValid = formModel.compileFormValuesToArgs(rich.fields, { ...richInit.values, model: 'openai/gpt-5', paths: [' a ', '', '  b  '], profile: 'ops', repoDir: '/srv/repo' }, { ...richInit.touched, model: true, paths: true, profile: true, repoDir: true }, 'en')
  assert.ok(richValid.ok)
  if (richValid.ok) assert.deepEqual(richValid.args, { paths: [' a ', '', '  b  '], model: 'openai/gpt-5', profile: 'ops', repoDir: '/srv/repo' })
  for (const [json, reason] of [['{"extraField": 1}', 'unknown_keys'], ['{"workers": "not-a-num"}', 'incompatible_value'], ['{"repoDir": 123}', 'incompatible_value']] as const) {
    const res = formModel.hydrateFormValuesFromJson(rich.fields, json)
    assert.ok(!res.ok && res.reason === reason)
  }
  const unlisted = formModel.hydrateFormValuesFromJson(rich.fields, '{"env": "canary", "node": "ghost-node", "repoDir": "/data/proj", "scopes": ["test", "legacy"]}')
  assert.ok(unlisted.ok && unlisted.values['env'] === 'canary' && unlisted.values['node'] === 'ghost-node' && unlisted.values['repoDir'] === '/data/proj')
  if (unlisted.ok) assert.deepEqual(unlisted.values['scopes'], ['test', 'legacy'])

  const fileEx = formModel.extractSchemaFormFields({ type: 'object', required: ['configFile'], properties: { configFile: { type: 'string', format: 'file', title: '配置文件', description: '/srv/app/config.json' }, envFile: { type: 'string', format: 'file' } } })
  assert.deepEqual([fileEx.supported, fileEx.fields.map((f) => f.kind), formModel.toSchemaFieldSpec(fileEx.fields[0]!, 'en', 'gpu-1')], [true, ['file', 'file'], { kind: 'file', nodeId: 'gpu-1' }])
  const fileInit = formModel.buildInitialFormState(fileEx.fields)
  assert.equal(formModel.compileFormValuesToArgs(fileEx.fields, fileInit.values, fileInit.touched, 'en').ok, false)
  const fileOk = formModel.compileFormValuesToArgs(fileEx.fields, { configFile: '/srv/app/config.json', envFile: '' }, { configFile: true, envFile: false }, 'en')
  assert.ok(fileOk.ok)
  if (fileOk.ok) assert.deepEqual(fileOk.args, { configFile: '/srv/app/config.json' })
  assert.equal(formModel.hydrateFormValuesFromJson(fileEx.fields, '{"configFile": 42}').ok, false)
  const fileHyd = formModel.hydrateFormValuesFromJson(fileEx.fields, '{"configFile": "/srv/app/prod.json", "envFile": "/srv/app/.env"}')
  assert.ok(fileHyd.ok && fileHyd.values['configFile'] === '/srv/app/prod.json' && fileHyd.values['envFile'] === '/srv/app/.env')
  assert.deepEqual([formModel.extractSchemaFormFields({ type: 'string', properties: { a: { type: 'string' } } }).supported, formModel.extractSchemaFormFields({ properties: { a: { type: 'string' } } }).supported], [false, false])
})

test('工作流库 Screen：ListRow 列表、push 深链、搜索；详情抽屉 Standalone/Bind、Source 只读、草稿重置与两步删除', async () => {
  await mountLibrary({ onAction: (_p, id) => (id === 'list' ? LIST_RAW : undefined) }, {}, async ({ props, ui }) => {
    const triggers = [...ui.container.querySelectorAll<HTMLButtonElement>('button.helmx-list-row-trigger')]
    assert.deepEqual([ui.container.querySelectorAll('.helmx-list-row[data-workflow-name]').length, triggers.length], [3, 3])
    assert.ok(ui.container.querySelector('.screen-toolbar-bar .search-box-toolbar.search-box-sm') !== null && document.body.querySelector('.wf-lib-dialog') === null)
    for (const re of [/Workflow Library/, /发布流程/, /4 params/, /Metadata error: meta\.name is required/]) assert.match(ui.container.textContent!, re)
    await actClick(triggers[0]!)
    assert.deepEqual(props.setParamsRecords.filter((r) => 'wf' in r.patch), [{ patch: { wf: 'release' }, options: { push: true } }])

    const staleProps = makeScreenProps({ wf: 'deleted-wf' })
    ui.rerender(e(WorkflowLibraryScreen, staleProps))
    await flushAct()
    await actClick(ui.container.querySelectorAll<HTMLButtonElement>('button.helmx-list-row-trigger')[0]!)
    assert.deepEqual(staleProps.setParamsRecords.at(-1), { patch: { wf: 'release' }, options: { push: true } })

    ui.rerender(e(WorkflowLibraryScreen, makeScreenProps({ q: 'audit' })))
    await flushAct()
    assert.deepEqual([ui.container.querySelector<HTMLInputElement>('input[aria-label="Search workflow library"]')?.value, ui.container.querySelectorAll('.helmx-list-row[data-workflow-name]').length], ['audit', 1])
  }, { inlineDialog: false, initialTicks: 1 })

  await mountLibrary({
    conversations: [makeConvSummary(1)],
    onAction: (_p, id, input) =>
      id === 'list' ? LIST_RAW
      : id === 'get' ? ((input as { name?: string }).name === 'audit' ? { workflow: { name: 'audit', canRunWithoutArgs: true, description: '审计流程', updatedAt: 1_700_000_000_000, size: 1024, script: 'export const meta = { name: "audit", description: "审计流程" }\nreturn 2' } } : GET_RESULT)
      : id === 'delete' ? { deleted: true, name: 'release', path: '/data/workflows/release.js' } : undefined,
  }, { wf: 'release' }, async ({ h, props, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    assert.ok(drawer.querySelectorAll('textarea').length === 0 && !submitRunButton(drawer).disabled)
    assert.deepEqual(h.log.actions.find((c) => c.actionId === 'get')?.input, { name: 'release' })
    assert.equal(selectedNotify(drawer), 'Always')
    await actClick(buttonByText(drawer, 'Bind to new conversation'))
    assert.ok(drawer.textContent?.includes('Open a new conversation draft'))
    assert.ok(notifyOptions(drawer) === null)
    const bindButton = buttonByText(drawer, 'Continue in new conversation')
    await actClick(bindButton)
    await flushAct()
    assert.deepEqual(h.log.standbyOpens.at(-1), {
      profileId: 'coder',
      options: { cwd: '/tmp', references: [workflowReference('release', '发布流程：检查并发布')] },
    })
    assert.equal(h.log.actions.some((action) => action.pluginId === 'core:conversations'), false)
    assert.deepEqual(h.log.screens, [])
    await actClick(buttonByText(drawer, 'Standalone'))

    await actClick(buttonByText(drawer, 'JSON'))
    const argsInput = drawer.querySelector<HTMLInputElement>('.wf-lib-args-input')!
    await actSetValue(argsInput, '{oops}')
    assert.equal(argsInput.value, '{oops}')
    ui.rerender(e(WorkflowLibraryScreen, { ...makeScreenProps({ wf: 'audit' }), inlineDialog: true }))
    await flushAct()
    assert.equal(ui.container.querySelector<HTMLInputElement>('.wf-lib-dialog .wf-lib-args-input')!.value, '')

    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDialog: true }))
    await flushAct()
    const drawer2 = ui.container.querySelector('.wf-lib-dialog')!
    await actTab(exactButton(drawer2, 'Source'))
    assert.ok(/export const meta = \{ name: "release"/.test(drawer2.textContent!) && drawer2.querySelectorAll('textarea').length === 0)

    await actClick(exactButton(drawer2, 'Delete'))
    assert.ok(h.log.actions.filter((c) => c.actionId === 'delete').length === 0 && /Delete saved workflow "release"\?/.test(ui.container.textContent!))
    const dialog = ui.container.querySelector('[role="alertdialog"], .confirm-dialog, .helmx-dialog') ?? ui.container
    await actClick([...dialog.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete').at(-1)!)
    await flushAct()
    assert.deepEqual([h.log.actions.find((c) => c.actionId === 'delete')?.input, props.setParamsRecords.filter((r) => r.patch['wf'] === undefined).at(-1)], [{ name: 'release' }, { patch: { wf: undefined }, options: undefined }])
    assert.ok(h.log.notices.some((n) => n.tone === 'success' && n.message.includes('Deleted workflow release')) && h.log.actions.filter((c) => c.actionId === 'list').length >= 2)
  })
})

test.each([
  { id: 7, name: 'audit', description: 'Run audit', conversation: { title: '当前会话' }, expected: { profileId: 'coder' }, fromList: true },
  { id: 12, name: 'runtime-wf', description: 'Runtime', conversation: { model: 'faux/runtime', runtimeModelOverride: true, thinkingLevel: 'high' as const }, expected: { profileId: 'coder' } },
  { id: 14, name: 'profile-wf', description: 'Profile', conversation: { profileId: '' }, expected: {} },
])('绑定新会话打开标准草稿并附上工作流引用 ($name)', async ({ id, name, description, conversation, expected, fromList }) => {
  const workflow = { name, description, updatedAt: 1, size: 100 }
  const script = fromList ? 'export const meta = { name: "audit" }\nreturn 1' : 'return 1'
  const params = { conversationId: String(id), ...(fromList ? {} : { wf: name }) }
  await mountLibrary({
    conversationId: id, conversations: [makeConvSummary(id, conversation)],
    onAction: (_p, action) => action === 'list' ? { workflows: [workflow] } : action === 'get' ? { workflow: { ...workflow, script } } : undefined,
  }, params, async ({ h, ui, rerender }) => {
    if (fromList) {
      const trigger = ui.container.querySelector<HTMLButtonElement>(`[data-workflow-name="${name}"] button.helmx-list-row-trigger`)
      assert.ok(trigger)
      await actClick(trigger)
      await rerender()
    }
    const bind = ui.container.querySelector<HTMLButtonElement>('.wf-lib-dialog .wf-lib-run-actions button[data-action="bind-new-conversation"]')
    assert.ok(bind)
    await actClick(bind)
    await flushAct()
    assert.deepEqual(h.log.standbyOpens.at(-1), { ...expected, options: { cwd: '/tmp', references: [workflowReference(name, description)] } })
    assert.equal(h.log.actions.some((action) => action.pluginId === 'core:conversations'), false)
    assert.deepEqual(h.log.screens, [])
    assert.equal(h.log.notices.length, 0)
  })
})

test.each([
  { notify: 'always', showUnread: true },
  { notify: 'never', showUnread: false },
] as const)('独立运行 $notify 保留即时启动错误、审批和结果查看', async ({ notify, showUnread }) => {
  const initialRun = makeWfRun('wf_std_1', 'audit', { savedName: 'audit', notify, nodeId: 'gpu-box', cwd: '/srv/app', profileId: 'ops', carrierConversationId: 41, updatedAt: 1100, nodes: [{ id: 'step-0', kind: 'agent', label: 'Inspect repo', status: 'running', conversationId: 42, startedAt: 1005 }] })
  const settledRun: WorkflowRunSummary = { ...initialRun, status: 'completed', updatedAt: 2000, result: 'Audit finished cleanly', hasResult: true, nodes: [{ id: 'step-0', kind: 'agent', label: 'Inspect repo', status: 'done', conversationId: 42, startedAt: 1005, settledAt: 1990 }] }
  let inspectCalls = 0, createCalls = 0, runCalls = 0
  await mountLibrary({
    conversations: [makeConvSummary(41, { title: '[workflow] audit', ownedBy: 'helmx', pendingAskCount: 0 }), makeConvSummary(42, { title: 'Inspect repo', ownedBy: 'helmx', parentConversationId: 41, pendingAskCount: 1 })],
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu-1' }],
    profiles: [{ id: 'ops', name: 'Ops Engineer' }],
    pluginDocs: { 'builtin:workflow/runs-signal': { rev: 1, runningCount: 1, standaloneRunningCount: 1, tone: 'accent', updatedAt: 1100 } },
    onAction: (pluginId, actionId, input) => {
      if (pluginId === 'builtin:workflow' && actionId === 'list') return { workflows: [{ name: 'audit', description: 'Run audit', updatedAt: 1, size: 100, inputSchema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string' }, fix: { type: 'boolean', default: true } } } }] }
      if (pluginId === 'builtin:workflow' && actionId === 'get') return { workflow: { name: 'audit', description: 'Run audit', updatedAt: 1, size: 100, script: 'export const meta = { name: "audit", description: "d" }\nreturn 1' } }
      if (pluginId === 'builtin:workflow' && actionId === 'run') {
        if (++runCalls === 1) throw new Error('Target node is offline')
        return { run: initialRun }
      }
      if (pluginId === 'builtin:workflow' && actionId === 'inspect') return { run: ++inspectCalls === 1 ? initialRun : settledRun }
      if (pluginId === 'core:conversations' && actionId === 'create') {
        if (++createCalls === 1) throw new Error('Target node is offline')
        return makeConvSummary(99, { title: String((input as { title?: string }).title ?? 'new'), ownedBy: 'human' })
      }
      return pluginId === 'core:conversations' && actionId === 'send' ? { submissionId: 777 } : undefined
    },
  }, { wf: 'audit' }, async ({ h, props, ui, rerender }) => {
    const drawer = ui.container.querySelector('.wf-lib-dialog')!
    if (notify === 'never') await actClick(exactButton(notifyOptions(drawer)!, 'Silent'))
    await actClick(submitRunButton(drawer))
    assert.ok(h.log.actions.filter((a) => a.actionId === 'run').length === 0 && /branch is required/.test(drawer.textContent!))
    const inputs = [...drawer.querySelectorAll<HTMLInputElement>('input[type="text"]')]
    const cwdInput = inputs.find((i) => i.placeholder.includes('/path/to/repo'))!
    await actSetValue(cwdInput, '/srv/app')
    await actSetValue(inputs.find((i) => i !== cwdInput)!, 'main')
    await actClick(submitRunButton(drawer))
    assert.match(drawer.textContent ?? '', /Run failed: Target node is offline/)
    assert.deepEqual(h.log.notices, [])
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(h.log.actions.find((a) => a.pluginId === 'builtin:workflow' && a.actionId === 'run')?.input, { name: 'audit', cwd: '/srv/app', args: { branch: 'main' }, ...(notify === 'never' ? { notify } : {}) })
    assert.deepEqual([props.params['wf'], props.params['run']], [undefined, undefined])
    assert.deepEqual(h.log.notices, [])

    await rerender({ run: 'wf_std_1' })
    const runDrawer = ui.container.querySelector('.wf-run-dialog')!
    assert.match(runDrawer.textContent!, /Approval required in child agent/)
    await actClick(buttonByText(runDrawer, 'Review & approve'))
    assert.deepEqual(h.log.drawers, [42])

    h.setPluginDoc('builtin:workflow/runs-signal', { rev: 2, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: 2000, activityItems: showUnread ? [{ id: 'wf_std_1', title: 'audit', subtitle: 'Audit finished cleanly', statusTone: 'done', statusLabel: { en: 'Completed', 'zh-CN': '已完成' } }] : [] })
    await flushAct()
    assert.match(runDrawer.textContent!, /Audit finished cleanly/)
    assert.deepEqual(h.log.actions.filter((a) => a.pluginId === 'builtin:workflow' && a.actionId === 'mark_read').map((a) => a.input), showUnread ? [{ runId: 'wf_std_1' }] : [])

    const discuss = buttonByText(runDrawer, 'Discuss result')
    await actClick(discuss)
    assert.match(runDrawer.textContent ?? '', /Discuss result failed: Target node is offline/)
    assert.deepEqual(h.log.notices, [])
    assert.deepEqual(h.log.screens, [])
    await actClick(discuss)
    await flushAct()
    assert.doesNotMatch(runDrawer.textContent ?? '', /Target node is offline/)
    assert.deepEqual(h.log.actions.find((a) => a.pluginId === 'core:conversations' && a.actionId === 'create')?.input, { title: 'audit (wf_std_1)', nodeId: 'gpu-box', cwd: '/srv/app', profileId: 'ops' })
    const sendIn = h.log.actions.find((a) => a.pluginId === 'core:conversations' && a.actionId === 'send')?.input as { conversationId?: number; text?: string }
    assert.ok(sendIn.conversationId === 99 && /Audit finished cleanly/.test(sendIn.text ?? ''))
    assert.deepEqual(h.log.screens, ['conversation:99'])
  })
})

test('Runs 页签筛选与批量恢复；统一排序、StatusLight 槽位、RunDrawer 共享详情与 skillSource', async () => {
  const runsPayload: WorkflowRunSummary[] = [
    makeWfRun('wf_old_fail', 'release', { savedName: 'release', status: 'failed', resumable: true, notify: 'never', error: 'step 1 failed', createdAt: 100, updatedAt: 200 }),
    makeWfRun('wf_new_done', 'release', { savedName: 'release', conversationId: 3, status: 'completed', createdAt: 300, updatedAt: 400, phases: [{ title: '构建' }], nodes: [{ id: 'n1', kind: 'agent', status: 'done', phaseTitle: '构建', label: '编译', output: 'ok' }], hasResult: true, result: '## 发布成功\n\n已部署至生产环境' }),
    makeWfRun('wf_running', 'release', { savedName: 'release', status: 'running', createdAt: 250, updatedAt: 350, skillSource: { skillId: 'code-review', path: 'workflows/review.js' } }),
    makeWfRun('wf_blocked', 'release', { savedName: 'release', conversationId: 2, status: 'running', createdAt: 50, updatedAt: 90, nodes: [{ id: 'n_ask', kind: 'agent', status: 'running', conversationId: 41, label: '人工审批' }] }),
  ]
  await mountLibrary({
    conversationId: 2, coldSummaries: [makeConvSummary(2), makeConvSummary(41, { parentConversationId: 2, status: 'blocked', pendingAskCount: 1, title: '审批中节点' })],
    onAction: (_p, id, input) =>
      id === 'list' ? LIST_RAW : id === 'get' ? GET_RESULT
      : id === 'runs' ? (() => {
        const runs = (input as { standalone?: boolean } | undefined)?.standalone === true ? runsPayload.filter(r => r.conversationId === undefined) : runsPayload
        const conversations = new Map([[41, makeConvSummary(41, { status: 'blocked', pendingAskCount: 1 })]])
        runs.sort((a, b) => compareRunPagePositions(workflowRunPosition(a, conversations), workflowRunPosition(b, conversations)))
        return { runs, total: runs.length, version: 'current', resumableStandaloneCount: 1, runningCount: runs.filter(run => run.status === 'running').length }
      })()
      : id === 'inspect' ? (() => { const f = runsPayload.find((r) => r.id === (input as { runId?: string } | undefined)?.runId); return f ? { run: f } : undefined })()
      : id === 'resume_failed' ? { resumed: [{ id: 'wf_new_1', notify: 'never' }, { id: 'wf_new_2', notify: 'auto' }, { id: 'wf_new_3', notify: 'always' }], skipped: [] } : undefined,
  }, {}, async ({ h, props, ui, rerender }) => {
    await actClick(buttonByText(ui.container, 'Runs'))
    await rerender()
    assert.deepEqual([props.params['tab'], [...ui.container.querySelectorAll('.helmx-list-row[data-run-id]')].map((el) => el.getAttribute('data-run-id'))], ['runs', ['wf_blocked', 'wf_running', 'wf_new_done', 'wf_old_fail']])
    assert.deepEqual(h.port.getConversationWorkingSet(), [])
    assert.ok(ui.container.querySelector('[data-run-id="wf_blocked"] .helmx-status-light[data-tone="blocked"]'))
    assert.match(ui.container.querySelector('.helmx-list-row[data-run-id="wf_running"]')?.textContent ?? '', /code-review\/workflows\/review\.js/)

    const filterBar = ui.container.querySelector('.wf-runs-filter-bar')!
    await actClick(buttonByText(filterBar, 'Standalone'))
    await flushAct()
    assert.deepEqual([h.log.actions.filter((a) => a.actionId === 'runs').at(-1)?.input, ui.container.querySelectorAll('.helmx-list-row[data-run-id]').length], [{ limit: 20, order: 'display', standalone: true }, 2])
    await actClick(buttonByText(filterBar, 'Resume failed (1)'))
    await flushAct()
    assert.deepEqual(h.log.actions.find((a) => a.actionId === 'resume_failed')?.input, { standalone: true })
    assert.deepEqual(h.log.notices, [])

    await rerender({ tab: undefined, wf: 'release' })
    const libDrawer = ui.container.querySelector('.wf-lib-dialog')!
    await actClick(buttonByText(libDrawer, 'Runs'))
    await flushAct()
    assert.deepEqual([...libDrawer.querySelectorAll('.helmx-list-row[data-run-id]')].map((el) => el.getAttribute('data-run-id')), ['wf_blocked', 'wf_running', 'wf_new_done', 'wf_old_fail'])
    assert.ok(libDrawer.querySelector('.helmx-list-row[data-run-id] .helmx-list-row-leading .helmx-status-light') === null && libDrawer.querySelectorAll('.helmx-list-row[data-run-id] .helmx-list-row-status .helmx-status-light').length === 4)

    await actClick(libDrawer.querySelector<HTMLElement>('[data-run-id="wf_new_done"]')!)
    await rerender()
    const runDrawer = ui.container.querySelector('.wf-run-dialog')!
    const phaseHead = runDrawer.querySelector('.wf-phases .wf-phase-head')!
    assert.ok(runDrawer.querySelector('.helmx-modal-title .helmx-status-light') === null && runDrawer.querySelector('.helmx-modal-title-row .helmx-status-light') !== null && phaseHead.querySelector('.badge') !== null && phaseHead.lastElementChild?.classList.contains('helmx-status-light') && runDrawer.querySelector('.wf-result-box .wf-result-actions button') !== null && /已部署至生产环境/.test(runDrawer.textContent ?? ''))

    await rerender({ tab: 'runs', run: 'wf_running' }, 2)
    const skillText = ui.container.querySelector('.wf-run-dialog')?.textContent ?? ''
    assert.ok(/Skill script/.test(skillText) && /code-review\/workflows\/review\.js/.test(skillText))
  }, { initialTicks: 1 })
})

test.each([
  { label: '工作流定义', routeParam: 'wf', routeValue: 'release', scope: { savedName: 'release' }, returnTab: 'Run' },
  { label: '快捷预设', routeParam: 'preset', routeValue: 'preset_release', scope: { presetId: 'preset_release' }, returnTab: 'Configuration' },
])('$label 运行记录保留筛选和总数，可翻过原来的 50 条上限', async ({ routeParam, routeValue, scope, returnTab }) => {
  const preset = makeWfPreset('preset_release', 'Staging Release', 'release')
  const history = Array.from({ length: 53 }, (_, i) => makeWfRun(`wf_history_${i}`, `Run ${i}`, {
    savedName: 'release', presetId: preset.id, status: 'completed', createdAt: 100 + i, updatedAt: 300 - i, settledAt: 300 - i,
  }))
  const unrelated = makeWfRun('wf_other', 'Other run', { savedName: 'audit', presetId: 'preset_other' })
  const position = (run: WorkflowRunSummary) => workflowRunPosition(run, new Map())
  await mountLibrary({ onAction: (_plugin, action, input) => {
    if (action === 'list') return LIST_RAW
    if (action === 'get') return GET_RESULT
    if (action === 'preset_list') return { presets: [preset] }
    if (action !== 'runs') return undefined
    const { limit, before, savedName, presetId } = input as { limit: number; before?: string; savedName?: string; presetId?: string }
    const runs = [...history, unrelated].filter(run => (savedName === undefined || run.savedName === savedName) && (presetId === undefined || run.presetId === presetId))
    runs.sort((a, b) => compareRunPagePositions(position(a), position(b)))
    const { rows, nextCursor } = selectRunPage(runs, position, { limit, before, scope: 'history' })
    return { runs: rows, nextCursor, total: runs.length, version: 'current', resumableStandaloneCount: 0, runningCount: 0 }
  } }, { [routeParam]: routeValue }, async ({ h, ui }) => {
    const dialog = ui.container.querySelector('.wf-lib-dialog')!
    const runsTab = () => [...dialog.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find(tab => tab.textContent?.startsWith('Runs'))!
    const rows = () => [...dialog.querySelectorAll('.helmx-list-row[data-run-id]')].map(row => row.getAttribute('data-run-id'))
    const requests = () => h.log.actions.filter(call => call.actionId === 'runs').map(call => call.input)
    assert.equal(requests().length, 0)
    await actTab(runsTab())
    await flushAct()
    assert.deepEqual(rows(), history.slice(0, 20).map(run => run.id))
    assert.match(runsTab().textContent ?? '', /53/)
    await actClick(exactButton(dialog, 'Load more'))
    await actClick(exactButton(dialog, 'Load more'))
    assert.deepEqual(rows(), history.map(run => run.id))
    assert.match(runsTab().textContent ?? '', /53/)
    assert.ok(![...dialog.querySelectorAll('button')].some(button => button.textContent?.trim() === 'Load more'))
    const [first, ...rest] = requests()
    assert.deepEqual(first, { limit: 20, order: 'display', ...scope })
    assert.equal(rest.length, 2)
    for (const request of rest) {
      const { before, ...filters } = request as Record<string, unknown>
      assert.equal(typeof before, 'string')
      assert.deepEqual(filters, first)
    }
    await actTab(exactButton(dialog, returnTab))
    assert.match(runsTab().textContent ?? '', /53/)
    await actTab(runsTab())
    assert.deepEqual(rows(), history.map(run => run.id))
  })
})

test('工作流启动表单保留 JSON 中显式传入的 false，并显示对应条件字段', async () => {
  const schema = {
    type: 'object', properties: { auto: { type: 'boolean' }, label: { type: 'string', title: '手动标签' } },
    if: { properties: { auto: { const: false } }, required: ['auto'] },
    // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
    then: { required: ['label'] }, else: { properties: { label: false } },
  }
  await mountLibrary({ locale: 'zh-CN', onAction: singleWorkflowActions('branch', '条件表单', schema, 'wf_branch') }, { wf: 'branch' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    assert.ok(drawer.querySelector('input[aria-label="手动标签"]') === null)
    await actClick(buttonByText(drawer, 'JSON'))
    await actSetValue(drawer.querySelector<HTMLTextAreaElement>('.wf-lib-args-input')!, '{"auto":false}')
    await actClick(buttonByText(drawer, '表单'))
    const label = drawer.querySelector<HTMLInputElement>('input[aria-label="手动标签"]')!
    assert.ok(label)
    await actSetValue(label, '手动执行')
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(h.log.actions.find((action) => action.actionId === 'run')?.input, { name: 'branch', args: { auto: false, label: '手动执行' } })
  })
})

test('工作流库表单：富控件与 JSON 未知字段拦截；DirectoryInput 与 format=file 跨节点浏览', async () => {
  await mountLibrary({
    models: { models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] }] },
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: false }],
    profiles: [{ id: 'ops', name: 'Ops Engineer' }], locale: 'zh-CN',
    onAction: singleWorkflowActions('rich-wf', '富控件测试', {
      type: 'object',
      properties: {
        model: { type: 'string', format: 'model', title: '执行模型' }, targetNode: { type: 'string', format: 'node', title: '目标节点', default: 'local' },
        targetProfile: { type: 'string', format: 'profile', title: '目标预设' }, scopes: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, title: '检查范围', default: ['test'] },
        paths: { type: 'array', items: { type: 'string' }, title: '目标路径', default: ['packages/plugins'] }, retries: { type: 'integer', minimum: 1, maximum: 5, title: '重试次数', default: 2 },
      },
    }, 'wf_rich_1'),
  }, { wf: 'rich-wf' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    const modelBtn = drawer.querySelector<HTMLButtonElement>('button.helmx-model-picker-trigger[aria-label="执行模型"]')!
    assert.ok(drawer.querySelector('button[aria-label="检查范围"]') !== null && drawer.querySelector('button[aria-label="目标预设"]') !== null)
    assert.deepEqual([drawer.querySelector<HTMLTextAreaElement>('textarea')?.value, drawer.querySelector<HTMLInputElement>('input[type="number"]')?.value], ['packages/plugins', '2'])
    await actClick(drawer.querySelector<HTMLButtonElement>('button[aria-label="目标节点"]')!)
    const nodeTexts = [...drawer.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
    assert.ok(!nodeTexts.some((t) => t.includes('不指定')) && nodeTexts.some((t) => t.includes('gpu-1') && t.includes('离线')))
    await actClick([...drawer.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (el.textContent ?? '').includes('gpu-1'))!)
    await actClick(modelBtn)
    await actClick([...document.body.querySelector('.composer-model-popover')!.querySelectorAll<HTMLElement>('button.composer-model-row-main')].find((el) => (el.textContent ?? '').includes('gpt-5'))!)

    await actClick(buttonByText(drawer, 'JSON'))
    const jsonInput = drawer.querySelector<HTMLInputElement>('.wf-lib-args-input')!
    await actSetValue(jsonInput, '{"targetNode":"gpu-1","undeclared":42}')
    await actClick(buttonByText(drawer, '表单'))
    assert.ok(drawer.querySelector('.wf-lib-args-input') !== null && /undeclared/.test(drawer.textContent ?? ''))
    await actSetValue(jsonInput, '{"model":"openai/gpt-5","targetNode":"gpu-1","targetProfile":"ops","scopes":["test","build"],"paths":["packages/plugins","packages/web"],"retries":3}')
    await actClick(buttonByText(drawer, '表单'))
    assert.ok(drawer.querySelector('.wf-lib-args-input') === null)
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(h.log.actions.find((a) => a.pluginId === 'builtin:workflow' && a.actionId === 'run')?.input, { name: 'rich-wf', args: { model: 'openai/gpt-5', targetNode: 'gpu-1', targetProfile: 'ops', scopes: ['test', 'build'], paths: ['packages/plugins', 'packages/web'], retries: 3 } })
  })

  const dirCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const waitPicker = async (check: () => boolean, label: string) => {
    for (let i = 0; i < 50; i += 1) { if (check()) return; await act(async () => { await new Promise((r) => setTimeout(r, 10)) }) }
    assert.fail(`timeout waiting for ${label}`)
  }
  await mountLibrary({
    conversationId: 7, conversations: [makeConvSummary(7, { title: '构建盒会话', nodeId: 'build-box' })],
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }, { id: 'build-box', kind: 'byom', online: true }], locale: 'zh-CN',
    listNodeDirs: async (nodeId, opts) => {
      dirCalls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}), ...(opts?.includeFiles !== undefined ? { includeFiles: opts.includeFiles } : {}) })
      const home = ({ local: '/workspace/local-app', 'gpu-1': '/srv/gpu-repo', 'build-box': '/home/builder/project' } as Record<string, string>)[nodeId] ?? '/tmp'
      if (opts?.path !== undefined && opts.path !== home && !opts.path.startsWith(`${home}/`)) throw Object.assign(new Error(`missing: ${opts.path}`), { code: 'not_found' })
      const p0 = opts?.path ?? home
      return { nodeId, platform: 'posix' as const, path: p0, parent: '/', home: p0, entries: [{ name: 'sub', path: `${p0}/sub` }], truncated: false }
    },
    onAction: singleWorkflowActions('dir-wf', '目录测试', { type: 'object', properties: { repoDir: { type: 'string', format: 'directory', title: '仓库目录' } } }, 'wf_dir_1'),
  }, { wf: 'dir-wf' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    const browseBtns = [...drawer.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
    assert.equal(browseBtns.length, 2)
    const pick = async (scope: ParentNode, trigger: HTMLButtonElement, expectedPath: string, expectedNode: string) => {
      await actClick(trigger)
      await waitPicker(() => (scope.querySelector('.dir-picker-footer-path')?.textContent ?? '') === expectedPath, expectedPath)
      assert.equal(dirCalls.at(-1)?.nodeId, expectedNode)
      await actClick(scope.querySelector<HTMLButtonElement>('.dir-picker-footer-actions button.btn-primary')!)
    }
    await pick(drawer, browseBtns[0]!, '/workspace/local-app', 'local')
    assert.equal(drawer.querySelectorAll<HTMLInputElement>('input.cwd-picker-input')[0]!.value, '/workspace/local-app')
    await selectComboboxOption(drawer, drawer.querySelector<HTMLButtonElement>('.wf-target-grid button[role="combobox"]')!, 'gpu-1')
    assert.equal(drawer.querySelectorAll<HTMLInputElement>('input.cwd-picker-input')[0]!.value, '')
    await pick(drawer, browseBtns[0]!, '/srv/gpu-repo', 'gpu-1')
    await pick(drawer, drawer.querySelector<HTMLButtonElement>('.wf-args-form-fields button.cwd-picker-trigger')!, '/srv/gpu-repo', 'gpu-1')
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, { name: 'dir-wf', nodeId: 'gpu-1', cwd: '/srv/gpu-repo', args: { repoDir: '/srv/gpu-repo' } })

    await actClick(exactButton(ui.container, '关闭'))
    await flushAct()
    ui.rerender(e(WorkflowLibraryScreen, { ...makeScreenProps({ wf: 'dir-wf' }), inlineDialog: true }))
    await flushAct(2)
    const drawer2 = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    await actClick(exactButton(drawer2, '绑定新会话'))
    assert.ok(drawer2.textContent?.includes('打开新会话草稿并附上此工作流'))
    await actClick(ui.container.querySelector<HTMLButtonElement>('button[data-action="bind-new-conversation"]')!)
    await flushAct()
    assert.deepEqual(h.log.standbyOpens.at(-1), {
      profileId: 'coder',
      options: { nodeId: 'build-box', cwd: '/tmp', references: [workflowReference('dir-wf', '目录测试')] },
    })
    assert.equal(h.log.actions.some((a) => a.pluginId === 'core:conversations'), false)
    assert.deepEqual(h.log.screens, [])
  })

  dirCalls.length = 0
  await mountLibrary({
    locale: 'zh-CN', nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }],
    listNodeDirs: async (nodeId, opts) => {
      dirCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return { nodeId, platform: 'posix', home: '/srv/gpu-repo', path: opts?.path ?? '/srv/gpu-repo', parent: '/srv', truncated: false, entries: opts?.includeFiles ? [{ name: 'scripts', path: '/srv/gpu-repo/scripts', kind: 'directory' }, { name: 'config.yaml', path: '/srv/gpu-repo/config.yaml', kind: 'file' }] : [{ name: 'scripts', path: '/srv/gpu-repo/scripts', kind: 'directory' }] }
    },
    onAction: singleWorkflowActions('file-wf', '文件参数测试', { type: 'object', required: ['configFile'], properties: { configFile: { type: 'string', format: 'file', title: '配置文件', description: '/srv/gpu-repo/config.yaml' } } }, 'wf_file_1'),
  }, { wf: 'file-wf' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    await selectComboboxOption(drawer, drawer.querySelector<HTMLButtonElement>('.wf-target-grid button[role="combobox"]')!, 'gpu-1')
    const fileInput = drawer.querySelector<HTMLInputElement>('.wf-args-form-fields input.cwd-picker-input')!
    assert.ok(drawer.textContent?.includes('/srv/gpu-repo/config.yaml'))
    await actClick(drawer.querySelector<HTMLButtonElement>('.wf-args-form-fields button.cwd-picker-trigger')!)
    await waitPicker(() => drawer.querySelector('.dir-picker-body')?.textContent?.includes('config.yaml') === true, 'config.yaml')
    assert.deepEqual(dirCalls.at(-1), { nodeId: 'gpu-1', path: undefined, includeFiles: true })
    await actClick([...drawer.querySelectorAll('.helmx-list-row')].find((r) => r.textContent?.includes('config.yaml'))!.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!)
    assert.equal(fileInput.value, '/srv/gpu-repo/config.yaml')
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, { name: 'file-wf', nodeId: 'gpu-1', args: { configFile: '/srv/gpu-repo/config.yaml' } })
  })
})

test('导入本地脚本、快捷预设一键运行（含二次确认）与内联 resultPreview/error 展示', async () => {
  const importedScript = 'export const meta = { name: "local-import", description: "本地导入" }\nreturn "ok"'
  let workflowsList = [...LIST_RAW.workflows]
  let saveCalls = 0
  await mountLibrary({
    onAction: (_p, actionId, input) => {
      if (actionId === 'list') return { workflows: workflowsList }
      if (actionId === 'get') return (input as { name?: string }).name === 'local-import' ? { workflow: { name: 'local-import', description: '本地导入', updatedAt: 1_700_000_999_000, size: importedScript.length, script: importedScript } } : GET_RESULT
      if (actionId === 'save') {
        saveCalls += 1
        assert.equal((input as { overwrite?: boolean }).overwrite, undefined)
        if (saveCalls === 1) throw new Error('workflow "release" already exists; pass overwrite: true to replace')
        const wf = { name: 'local-import', canRunWithoutArgs: true, description: '本地导入', updatedAt: 1_700_000_999_000, size: importedScript.length }
        workflowsList = [...workflowsList, wf]
        return { created: true, workflow: wf }
      }
      return undefined
    },
  }, {}, async ({ h, props, ui, rerender }) => {
    const fileInput = ui.container.querySelector<HTMLInputElement>('input[type="file"].sr-only')!
    assert.ok(/\.js/.test(fileInput.accept) && /\.mjs/.test(fileInput.accept))
    let clicked = false
    fileInput.click = () => { clicked = true }
    await actClick(buttonByText(ui.container, 'Import script'))
    assert.equal(clicked, true)

    await act(async () => { await triggerFileInputChange(fileInput, { name: 'empty.js', size: 3, text: async () => '   ' }) })
    assert.ok(h.log.actions.filter((a) => a.actionId === 'save').length === 0 && /Selected file "empty\.js" is empty/.test(ui.container.textContent ?? '') && h.log.notices.length === 0)

    await act(async () => { await triggerFileInputChange(fileInput, { name: 'release.js', size: 64, text: async () => 'export const meta = { name: "release", description: "dup" }\nreturn 1' }) })
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'save').map((a) => a.input), [{ script: 'export const meta = { name: "release", description: "dup" }\nreturn 1' }])
    assert.match(ui.container.textContent ?? '', /already exists/)
    await actClick(exactButton(ui.container, 'Close'))
    assert.equal((ui.container.textContent ?? '').includes('already exists'), false)

    await act(async () => { await triggerFileInputChange(fileInput, { name: 'local-import.mjs', size: importedScript.length, text: async () => importedScript }) })
    assert.deepEqual([h.log.actions.filter((a) => a.actionId === 'save')[1]?.input, props.params['wf'], props.params['tab']], [{ script: importedScript }, 'local-import', undefined])
    await rerender()
    assert.match(ui.container.querySelector('.wf-lib-dialog [role="status"]')?.textContent ?? '', /Imported workflow local-import/)
    assert.deepEqual(h.log.notices, [])
    assert.ok(h.log.actions.filter((a) => a.actionId === 'list').length >= 2)
  }, { initialTicks: 1 })

  let rejectQuickRun = false
  const startedRuns = [
    makeWfRun('wf_preset_run_1', 'Deploy Staging', { savedName: 'release', presetId: 'preset_stage', presetName: 'Deploy Staging', nodeId: 'gpu-1', cwd: '/srv/staging', createdAt: 2000, updatedAt: 2000, args: { env: 'staging' } }),
    makeWfRun('wf_preset_run_2', 'Deploy Prod', { savedName: 'release', presetId: 'preset_prod', presetName: 'Deploy Prod', createdAt: 2100, updatedAt: 2100 }),
    makeWfRun('wf_audit_quick_1', 'audit', { savedName: 'audit', createdAt: 2200, updatedAt: 2200 }),
  ]
  await mountLibrary({
    onAction: (_p, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'preset_list') return {
        presets: [
          makeWfPreset('preset_stage', 'Deploy Staging', 'release', { description: 'Pull latest image and rebuild staging', notify: 'never', nodeId: 'gpu-1', cwd: '/srv/staging', args: { env: 'staging' }, lastRun: { id: 'wf_old', status: 'completed', createdAt: 1500, updatedAt: 1800 } }),
          makeWfPreset('preset_prod', 'Deploy Prod', 'release', { nodeId: 'local', cwd: '/srv/docker/prod-app', notify: 'auto', confirmBeforeRun: true, args: { env: 'prod' }, updatedAt: 1900 }),
          makeWfPreset('preset_broken', 'Broken Preset', 'deleted_wf', { updatedAt: 1800, health: { status: 'missing_workflow', message: 'Workflow deleted_wf missing' } }),
        ],
      }
      if (actionId === 'run') {
        if (rejectQuickRun) throw new Error('Target node is offline')
        const rec = input as Record<string, unknown>
        const found = startedRuns[rec['preset'] === 'preset_stage' ? 0 : rec['preset'] === 'preset_prod' ? 1 : rec['name'] === 'audit' ? 2 : -1]
        return found ? { run: found } : undefined
      }
      if (actionId === 'inspect') { const found = startedRuns.find((r) => r.id === (input as Record<string, unknown>)['runId']); return found ? { run: found } : undefined }
      return undefined
    },
  }, {}, async ({ h, props, ui }) => {
    assert.deepEqual([ui.container.querySelectorAll('.helmx-list-row[data-preset-id]').length, ui.container.querySelectorAll('.helmx-select-card').length, [...ui.container.querySelectorAll('.screen-header .stack-row button')].map((b) => b.textContent?.trim())], [3, 0, ['Import script', 'New preset']])
    const stageRow = ui.container.querySelector('[data-preset-id="preset_stage"]')!
    const prodRow = ui.container.querySelector('[data-preset-id="preset_prod"]')!
    for (const sel of ['.helmx-list-row-leading', '.helmx-list-row-meta', '.helmx-list-row-trailing', '.wf-lib-row-facts']) assert.ok(stageRow.querySelector(sel) === null)
    assert.ok(Boolean(stageRow.querySelector('.helmx-list-row-status')!.compareDocumentPosition(stageRow.querySelector('.helmx-list-row-actions')!) & 4) && stageRow.querySelectorAll('.helmx-list-row-actions button').length === 1)
    assert.deepEqual([stageRow.querySelector('.helmx-list-row-desc')?.textContent, prodRow.querySelector('.helmx-list-row-desc')?.textContent, ui.container.querySelector<HTMLButtonElement>('[data-preset-id="preset_broken"] .wf-quick-run-btn')!.disabled], ['Pull latest image and rebuild staging', 'release · …/docker/prod-app', true])

    const releaseRow = ui.container.querySelector('.helmx-list-row[data-workflow-name="release"]')!
    const auditRow = ui.container.querySelector('.helmx-list-row[data-workflow-name="audit"]')!
    assert.ok(releaseRow.querySelector('.wf-lib-row-facts') === null && releaseRow.querySelector('.helmx-list-row-trailing') === null && releaseRow.querySelector('.helmx-list-row-actions') === null && auditRow.querySelector('.helmx-list-row-meta') === null)
    const auditQuickRunBtn = auditRow.querySelector<HTMLButtonElement>('.helmx-list-row-actions .wf-quick-run-btn')!

    await actClick(stageRow.querySelector<HTMLButtonElement>('.wf-quick-run-btn')!)
    assert.deepEqual([h.log.actions.find((a) => a.actionId === 'run')?.input, props.params['run']], [{ preset: 'preset_stage' }, undefined])
    assert.deepEqual(h.log.notices, [])
    await actClick(prodRow.querySelector<HTMLButtonElement>('.wf-quick-run-btn')!)
    assert.equal(h.log.actions.filter((a) => a.actionId === 'run').length, 1)
    assert.deepEqual(h.log.notices, [])
    await actClick(exactButton(ui.container, 'Run preset'))
    assert.deepEqual([h.log.actions.filter((a) => a.actionId === 'run')[1]?.input, props.params['run']], [{ preset: 'preset_prod' }, undefined])
    assert.deepEqual(h.log.notices, [])
    await actClick(auditQuickRunBtn)
    assert.deepEqual([h.log.actions.filter((a) => a.actionId === 'run')[2]?.input, props.params['run']], [{ name: 'audit' }, undefined])
    assert.deepEqual(h.log.notices, [])
    rejectQuickRun = true
    await actClick(auditQuickRunBtn)
    assert.deepEqual(h.log.notices, [{ tone: 'error', message: 'Run failed: Target node is offline' }])
  })

  await mountLibrary({
    onAction: (_p, id) =>
      id === 'list' ? LIST_RAW
      : id === 'preset_list' ? { presets: [makeWfPreset('preset_ok', 'Sync Ledger', 'audit', { description: 'Daily sync', lastRun: { id: 'wf_ok_1', status: 'completed', createdAt: 1500, updatedAt: 2100, settledAt: 2100, resultPreview: 'Synced 12 rows cleanly\nExtra detail line' } }), makeWfPreset('preset_fail', 'Nightly Backup', 'audit', { description: 'Backup DB', lastRun: { id: 'wf_fail_1', status: 'failed', createdAt: 1600, updatedAt: 2200, settledAt: 2200, error: 'Disk full on /mnt/backup\nsecond line' } })] }
      : id === 'runs' ? { runs: [makeWfRun('wf_run_ok', 'Sync Ledger', { kind: 'workflow', status: 'completed', createdAt: 1500, updatedAt: 2100, settledAt: 2100, resultPreview: 'Synced 12 rows cleanly\nExtra detail line' }), makeWfRun('wf_run_fail', 'Nightly Backup', { kind: 'workflow', status: 'failed', createdAt: 1600, updatedAt: 2200, settledAt: 2200, error: 'Disk full on /mnt/backup' })], hasMore: false, total: 2, resumableStandaloneCount: 0, runningCount: 0, version: 'current' } : undefined,
  }, {}, async ({ ui, rerender }) => {
    assert.deepEqual([ui.container.querySelector('[data-preset-id="preset_ok"] .helmx-list-row-desc')?.textContent, ui.container.querySelector('[data-preset-id="preset_fail"] .helmx-list-row-desc')?.textContent], ['Synced 12 rows cleanly', 'Disk full on /mnt/backup'])
    await rerender({ tab: 'runs' }, 2)
    assert.deepEqual([ui.container.querySelector('[data-run-id="wf_run_ok"] .helmx-list-row-desc')?.textContent, ui.container.querySelector('[data-run-id="wf_run_fail"] .helmx-list-row-desc')?.textContent], ['Synced 12 rows cleanly', 'Disk full on /mnt/backup'])
  })
})

test('定义页单次选择运行通知，保存为预设时沿用表单策略', async () => {
  const workflowActions = singleWorkflowActions('audit', 'Run audit', { type: 'object' }, 'wf_audit')
  const actions = (_plugin: string, action: string) => {
    if (action === 'preset_list') return { presets: [] }
    if (action === 'preset_save') return { created: true, preset: makeWfPreset('audit_auto', 'audit', 'audit', { notify: 'auto' }) }
    return workflowActions(_plugin, action)
  }
  await mountLibrary({ onAction: actions }, { wf: 'audit' }, async ({ h, props, ui, rerender }) => {
    const dialog = () => ui.container.querySelector('.wf-lib-dialog')!
    assert.deepEqual([...notifyOptions(dialog())!.querySelectorAll('[role="tab"]')].map((option) => option.textContent), [
      'Always', 'Auto', 'Silent',
    ])
    await actClick(exactButton(notifyOptions(dialog())!, 'Silent'))
    await actClick(submitRunButton(dialog()))
    assert.deepEqual(h.log.actions.find((action) => action.actionId === 'run')?.input, { name: 'audit', notify: 'never' })
    assert.deepEqual(h.log.notices, [])

    await rerender()
    await rerender({ wf: 'audit' })
    assert.equal(selectedNotify(dialog()), 'Always')
    await actClick(exactButton(notifyOptions(dialog())!, 'Auto'))
    await actClick(exactButton(dialog(), 'Save as preset'))
    assert.equal(props.params['preset'], '__new__')
    await rerender()
    assert.equal(selectedNotify(dialog()), 'Auto')
    await actClick(exactButton(dialog(), 'Save'))
    assert.deepEqual(h.log.actions.find((action) => action.actionId === 'preset_save')?.input, {
      name: 'audit', workflowName: 'audit', notify: 'auto', confirmBeforeRun: false, pinned: false,
    })
  })
})

test('仅改预设通知保留原始参数顺序与未填写的默认字段', async () => {
  const args = { tag: 'release', env: 'staging' }
  const preset = makeWfPreset('nightly', 'Nightly', 'release', { args })
  await mountLibrary({
    onAction: (_plugin, action) => action === 'list' ? LIST_RAW : action === 'preset_list' ? { presets: [preset] } : { created: false, preset },
  }, { preset: preset.id }, async ({ h, ui }) => {
    const dialog = ui.container.querySelector('.wf-lib-dialog')!
    assert.ok(exactButton(dialog, 'Save').disabled)
    await actClick(exactButton(notifyOptions(dialog)!, 'Silent'))
    await actClick(exactButton(dialog, 'Cancel'))
    await actClick(exactButton(ui.container.querySelector('[role="alertdialog"]')!, 'Cancel'))
    assert.equal(selectedNotify(dialog), 'Silent')
    await actClick(exactButton(dialog, 'Save'))
    assert.ok(exactButton(dialog, 'Save').disabled)
    const saved = h.log.actions.find(action => action.actionId === 'preset_save')?.input as WorkflowPresetView
    assert.equal(saved.notify, 'never')
    assert.equal(JSON.stringify(saved.args), JSON.stringify(args))
  })
})

test('独立运行关闭表单后仍报告迟到的启动错误', async () => {
  const pending = deferred<never>()
  const actions = singleWorkflowActions('audit', 'Run audit', { type: 'object' }, 'wf_audit')
  await mountLibrary({ onAction: (plugin, action) => action === 'run' ? pending.promise : actions(plugin, action) }, { wf: 'audit' }, async ({ h, ui, navigate }) => {
    const dialog = ui.container.querySelector('.wf-lib-dialog')!
    await actClick(exactButton(notifyOptions(dialog)!, 'Silent'))
    await actClick(submitRunButton(dialog))
    await navigate({})
    await act(async () => { pending.reject(new Error('Target node is offline')) })
    assert.deepEqual(h.log.notices, [{ tone: 'error', message: 'Run failed: Target node is offline' }])
  })
})

test('快捷预设区分默认和显式全部通知，编辑保存后能恢复默认', async () => {
  let preset = makeWfPreset('audit_preset', 'Nightly Audit', 'audit')
  await mountLibrary({
    onAction: (_plugin, action, input) => {
      if (action === 'list') return LIST_RAW
      if (action === 'preset_list') return { presets: [preset] }
      if (action === 'preset_save') {
        const { notify, description } = input as Pick<WorkflowPresetView, 'notify' | 'description'>
        preset = makeWfPreset(preset.id, preset.name, preset.workflowName, { notify, description })
        return { created: false, preset }
      }
    },
  }, { preset: preset.id }, async ({ h, ui, navigate }) => {
    const dialog = () => ui.container.querySelector('.wf-lib-dialog')!
    const save = async () => {
      await actClick(exactButton(dialog(), 'Save'))
      const saved = h.log.actions.filter((action) => action.actionId === 'preset_save').at(-1)?.input
      assert.ok(saved && typeof saved === 'object')
      await navigate({})
      await navigate({ preset: preset.id })
      return saved
    }
    assert.equal(selectedNotify(dialog()), 'Default')
    assert.match(dialog().textContent ?? '', /Notify always for manual runs and as needed for automated runs/)
    await actSetValue(dialog().querySelector<HTMLInputElement>('input[placeholder="Short note about what this preset runs"]')!, 'Updated description')
    assert.deepEqual(await save(), {
      id: preset.id, overwrite: true, name: preset.name, workflowName: 'audit', description: 'Updated description', confirmBeforeRun: false, pinned: false,
    })
    assert.equal(selectedNotify(dialog()), 'Default')

    await actClick(exactButton(notifyOptions(dialog())!, 'Always'))
    assert.equal((await save() as WorkflowPresetView).notify, 'always')
    assert.equal(selectedNotify(dialog()), 'Always')

    await actClick(exactButton(notifyOptions(dialog())!, 'Default'))
    assert.equal(Object.hasOwn(await save(), 'notify'), false)
    assert.equal(selectedNotify(dialog()), 'Default')
  })
})

test('New preset stays open with save feedback while the preset list reloads', async () => {
  const savedPreset = makeWfPreset('p_new', 'Nightly Audit', 'audit')
  const slowList = deferred<{ presets: WorkflowPresetView[] }>()
  let listCalls = 0
  await mountLibrary({
    onAction: (_plugin, action) => {
      if (action === 'list') return { workflows: LIST_RAW.workflows.filter((wf) => wf.name === 'audit') }
      if (action === 'preset_list') return ++listCalls === 1 ? { presets: [] } : slowList.promise
      if (action === 'preset_save') return { created: true, preset: savedPreset }
    },
  }, { preset: '__new__' }, async ({ h, props, ui, rerender }) => {
    const dialog = ui.container.querySelector('.wf-lib-dialog')!
    await actSetValue(dialog.querySelector<HTMLInputElement>('input[placeholder="e.g. Deploy staging API"]')!, savedPreset.name)
    await selectComboboxOption(ui.container, dialog.querySelector<HTMLElement>('[role="combobox"]')!, 'audit')
    await actClick(exactButton(dialog, 'Save'))
    assert.equal(props.params['preset'], savedPreset.id)
    assert.equal(listCalls, 2)

    const checkSavedDialog = () => {
      const openDialog = ui.container.querySelector('.wf-lib-dialog')
      assert.equal(openDialog?.querySelector('.helmx-modal-title')?.textContent, savedPreset.name)
      assert.match(openDialog?.querySelector('[role="status"]')?.textContent ?? '', /Created preset "Nightly Audit"/)
      assert.deepEqual(h.log.notices, [])
    }
    await rerender()
    checkSavedDialog()
    await act(async () => { slowList.resolve({ presets: [savedPreset] }) })
    checkSavedDialog()
  })
})

test('Workflow preset deletion failure remains visible on the Runs tab and can be retried', async () => {
  const preset = makeWfPreset('p_delete', 'Staging Deploy', 'release')
  let deleteCalls = 0
  await mountLibrary({
    onAction: (_p, id) => {
      if (id === 'list') return LIST_RAW
      if (id === 'preset_list') return { presets: [preset] }
      if (id === 'runs') return { runs: [], hasMore: false, total: 0, resumableStandaloneCount: 0, runningCount: 0, version: 'current' }
      if (id === 'preset_delete') {
        if (++deleteCalls === 1) throw new Error('Preset is in use')
        return { deleted: true }
      }
    },
  }, { preset: preset.id }, async ({ h, ui, props }) => {
    const drawer = ui.container.querySelector('.wf-lib-dialog')!
    await actTab(exactButton(drawer, 'Runs'))
    const remove = exactButton(drawer, 'Delete')
    await actClick(remove)
    await actClick(exactButton(ui.container.querySelector('[role="alertdialog"]')!, 'Delete preset'))
    assert.match(drawer.textContent ?? '', /Preset is in use/)
    assert.deepEqual(h.log.notices, [])

    await actClick(remove)
    await actClick(exactButton(ui.container.querySelector('[role="alertdialog"]')!, 'Delete preset'))
    assert.equal(deleteCalls, 2)
    assert.equal(props.params['preset'], undefined)
    assert.deepEqual(h.log.notices.map(({ message, tone }) => ({ message, tone })), [{ message: 'Deleted preset "Staging Deploy"', tone: 'success' }])
  })
})

test('Workflow run mutation settlement follows the originating window and run', async () => {
  const related = makeWfRun('wf_related', 'Related run', { status: 'completed' })
  const source = makeWfRun('wf_source', 'Source run', { status: 'completed', replayedFrom: related.id })
  const fresh = makeWfRun('wf_fresh', 'Fresh run')
  let pending = deferred<{ run: WorkflowRunSummary }>()
  await mountLibrary({
    onAction: (_plugin, action, input) => {
      if (action === 'list') return LIST_RAW
      if (action === 'preset_list') return { presets: [] }
      if (action === 'run') return pending.promise
      if (action === 'inspect') return { run: (input as { runId: string }).runId === related.id ? related : source }
    },
  }, { run: source.id }, async ({ h, props, ui, rerender }) => {
    const clickRunButton = (text: string) => actClick(exactButton(ui.container.querySelector('.wf-run-dialog')!, text))
    const switchToRelated = async () => {
      await clickRunButton(related.id)
      assert.equal(props.params['run'], related.id)
      await rerender()
    }
    await clickRunButton('Re-run')
    await switchToRelated()
    await act(async () => { pending.reject(new Error('source run denied')) })
    assert.match(h.log.notices.at(-1)?.message ?? '', /source run denied/)
    assert.equal(h.log.notices.at(-1)?.tone, 'error')
    assert.doesNotMatch(ui.container.querySelector('.wf-run-dialog')?.textContent ?? '', /source run denied/)

    pending = deferred()
    await rerender({ run: source.id })
    await clickRunButton('Re-run')
    await switchToRelated()
    await act(async () => { pending.resolve({ run: fresh }) })
    assert.equal(props.params['run'], related.id)
    assert.deepEqual(h.log.notices.at(-1), { message: `Fresh re-run started (${fresh.id})`, tone: 'info' })

    pending = deferred()
    await rerender({ run: source.id })
    await clickRunButton('Re-run')
    await rerender({ run: undefined })
    await rerender({ run: source.id })
    await act(async () => { pending.reject(new Error('closed window denied')) })
    assert.match(h.log.notices.at(-1)?.message ?? '', /closed window denied/)
    assert.doesNotMatch(ui.container.querySelector('.wf-run-dialog')?.textContent ?? '', /closed window denied/)

    pending = deferred()
    await clickOverflowMenuItem(ui.container.querySelector('.wf-run-dialog')!, ui.container, 'More actions', 'Checkpoint replay')
    await actClick(exactButton(ui.container, 'Start replay'))
    await actClick(exactButton(ui.container, 'Cancel'))
    await act(async () => { pending.reject(new Error('checkpoint denied')) })
    assert.match(ui.container.querySelector('.wf-run-dialog [role="alert"]')?.textContent ?? '', /checkpoint denied/)
    assert.equal(h.log.notices.length, 3)
  })
})

test.each([
  { button: 'Re-run', inputKey: 'rerunFromRunId', feedback: 'Fresh re-run started' },
  { button: 'Resume', inputKey: 'resumeFromRunId', feedback: 'Resume initiated' },
])('静默运行执行 $button 后保留当前抽屉反馈，关闭后不弹出成功通知', async ({ button, inputKey, feedback }) => {
  const source = makeWfRun('wf_silent', 'Silent audit', { status: 'failed', resumable: true, notify: 'never' })
  const nextRun = makeWfRun('wf_silent_next', 'Silent audit', { notify: 'never' })
  let pending = deferred<{ run: WorkflowRunSummary }>()
  await mountLibrary({
    onAction: (_plugin, action, input) => {
      if (action === 'list') return LIST_RAW
      if (action === 'preset_list') return { presets: [] }
      if (action === 'inspect') return { run: (input as { runId: string }).runId === source.id ? source : nextRun }
      if (action === 'run') return pending.promise
    },
  }, { run: source.id }, async ({ h, props, ui, rerender }) => {
    const launch = () => actClick(exactButton(ui.container.querySelector('.wf-run-dialog')!, button))
    await launch()
    assert.deepEqual(h.log.actions.find((action) => action.actionId === 'run')?.input, { [inputKey]: source.id })
    await act(async () => { pending.resolve({ run: nextRun }) })
    assert.equal(props.params['run'], nextRun.id)
    await rerender()
    assert.ok(ui.container.querySelector('.wf-run-dialog [role="status"]')?.textContent?.includes(feedback))

    pending = deferred()
    await rerender({ run: source.id })
    await launch()
    await actClick(ui.container.querySelector<HTMLButtonElement>('.wf-run-dialog button[aria-label="Close"]')!)
    await rerender()
    await act(async () => { pending.resolve({ run: nextRun }) })
    assert.equal(props.params['run'], undefined)
    assert.deepEqual(h.log.notices, [])
  })
})

test('WorkflowRunDialog 重跑/脱敏/存为预设/重放、高频交互（置顶/改参重跑/同名覆盖确认）与 mark_read 边界', async () => {
  const normalRun = makeWfRun('wf_hist_1', 'Deploy Staging', { runtime: 'node', savedName: 'release', presetId: 'preset_stage', presetName: 'Deploy Staging', nodeId: 'gpu-1', cwd: '/srv/staging', status: 'completed', notify: 'never', updatedAt: 1500, hasResult: true, result: { ok: true }, liveOutput: 'Pulling image...\nHealthy after 2 checks', args: { env: 'staging', tag: 'v1.2.3' } })
  const freshRerun = { ...normalRun, id: 'wf_fresh_2', status: 'running' as const, createdAt: 2000, updatedAt: 2000 }
  const redactedRun = makeWfRun('wf_secret_1', 'release', { savedName: 'release', status: 'completed', updatedAt: 1200, args: { env: 'prod', token: '[REDACTED]' }, argsRedacted: true })

  let replayCalls = 0
  await mountLibrary({
    onAction: (_p, id, input) => {
      if (id === 'run' && (input as Record<string, unknown>)['resumeFromRunId'] && ++replayCalls === 1) throw new Error('Checkpoint unavailable')
      if (id === 'preset_save') return { created: true, preset: makeWfPreset('stage_copy', 'Deploy Staging', 'release', { notify: 'never' }) }
      return id === 'list' ? LIST_RAW : id === 'preset_list' ? { presets: [] } : id === 'run' ? { run: freshRerun }
        : id === 'inspect' ? { run: (input as Record<string, unknown>)['runId'] === redactedRun.id ? redactedRun : (input as Record<string, unknown>)['runId'] === freshRerun.id ? freshRerun : normalRun } : undefined
    },
  }, { run: normalRun.id }, async ({ h, props, ui, rerender }) => {
    const runDrawer = ui.container.querySelector('.wf-run-dialog')!
    for (const re of [/Node script/, /Output log/, /Pulling image\.\.\./, /Arguments/, /v1\.2\.3/, /Preset/]) assert.match(runDrawer.textContent ?? '', re)
    const notifyRow = [...runDrawer.querySelectorAll('.kv-key')].find((key) => key.textContent === 'Run notifications')
    assert.equal(notifyRow?.nextElementSibling?.textContent, 'Silent')
    assert.ok(Boolean(runDrawer.querySelector('.wf-result-box')!.compareDocumentPosition(runDrawer.querySelector('.wf-args-disclosure')!) & 4))
    const argsToggle = runDrawer.querySelector<HTMLButtonElement>('.wf-args-disclosure button[aria-expanded]')!
    assert.ok(argsToggle.getAttribute('aria-expanded') === 'false' && runDrawer.querySelector('.wf-args-disclosure .wf-pre') === null)
    await actClick(argsToggle)
    assert.ok(argsToggle.getAttribute('aria-expanded') === 'true' && /"tag": "v1\.2\.3"/.test(runDrawer.querySelector('.wf-args-disclosure .wf-pre')?.textContent ?? ''))
    assert.deepEqual([runDrawer.querySelectorAll('.helmx-modal-footer button').length, runDrawer.querySelectorAll('.helmx-modal-footer .btn-primary').length], [3, 1])

    const rerunBtn = exactButton(runDrawer, 'Re-run')
    assert.equal(rerunBtn.disabled, false)
    await actClick(rerunBtn)
    assert.deepEqual([h.log.actions.find((a) => a.actionId === 'run')?.input, props.params['run']], [{ rerunFromRunId: normalRun.id }, freshRerun.id])
    await rerender()
    assert.match(ui.container.querySelector('.wf-run-dialog [role="status"]')?.textContent ?? '', /Fresh re-run started/)
    assert.deepEqual(h.log.notices, [])

    await rerender({ run: normalRun.id, preset: undefined })
    const moreBtn = ui.container.querySelector<HTMLButtonElement>('.wf-run-dialog button[aria-label="More actions"]')!
    await act(async () => { moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await flushAct()
    const menuItems = [...ui.container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.ok(menuItems.some((el) => el.textContent?.includes('Checkpoint replay')))
    await actClick(menuItems.find((el) => el.textContent?.includes('Save as preset'))!)
    assert.deepEqual([props.params['preset'], props.params['run']], ['__new__', undefined])
    await rerender()
    const presetDialog = ui.container.querySelector('.wf-lib-dialog')!
    assert.equal(selectedNotify(presetDialog), 'Silent')
    await actClick(exactButton(presetDialog, 'Save'))
    assert.deepEqual(h.log.actions.find((action) => action.actionId === 'preset_save')?.input, {
      name: 'Deploy Staging', workflowName: 'release', nodeId: 'gpu-1', cwd: '/srv/staging', args: { env: 'staging', tag: 'v1.2.3' },
      notify: 'never', confirmBeforeRun: false, pinned: false,
    })

    await rerender({ run: normalRun.id, preset: undefined })
    await clickOverflowMenuItem(ui.container.querySelector('.wf-run-dialog')!, ui.container, 'More actions', 'Checkpoint replay')
    await flushAct()
    await actClick(exactButton(ui.container, 'Start replay'))
    assert.match(ui.container.textContent ?? '', /Checkpoint unavailable/)
    assert.deepEqual(h.log.notices, [])
    await actClick(exactButton(ui.container, 'Start replay'))
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, { resumeFromRunId: normalRun.id })
    assert.deepEqual(h.log.notices, [])

    await rerender({ run: redactedRun.id, preset: undefined })
    const redactedDrawer = ui.container.querySelector('.wf-run-dialog')!
    assert.ok(/Redacted/.test(redactedDrawer.textContent ?? '') && exactButton(redactedDrawer, 'Re-run').disabled)
  })

  const presetsState = [makeWfPreset('p_confirm', '高危发布预设', 'release', { nodeId: 'local', cwd: '/srv/app', args: { env: 'prod' }, confirmBeforeRun: true, pinned: false, createdAt: 100, updatedAt: 100 })]
  const nodeRun = makeWfRun('wf_node_edit_1', 'release', { savedName: 'release', runtime: 'node', nodeId: 'gpu-1', cwd: '/srv/app', args: { env: 'staging' }, status: 'completed', createdAt: 200, updatedAt: 250, settledAt: 250 })
  const saveCalls: Array<{ script?: string; overwrite?: boolean }> = []
  await mountLibrary({
    conversations: [makeConvSummary(1)], nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }], locale: 'zh-CN',
    onAction: (_p, id, input) => {
      if (id === 'list') return LIST_RAW
      if (id === 'get') return GET_RESULT
      if (id === 'preset_list') return { presets: presetsState }
      if (id === 'preset_save') { const rec = input as { id?: string; pinned?: boolean }; const t = presetsState.find((x) => x.id === rec.id); if (t) t.pinned = rec.pinned === true; return { created: false, preset: t ?? presetsState[0] } }
      if (id === 'inspect') return { run: nodeRun }
      if (id === 'save') {
        const rec = input as { script?: string; overwrite?: boolean }
        saveCalls.push(rec)
        if (rec.overwrite !== true) throw Object.assign(new Error('a workflow named release already exists'), { code: 'workflow_already_exists', status: 409, details: { name: 'release' } })
        return { created: false, workflow: LIST_RAW.workflows[0] }
      }
      return undefined
    },
  }, { preset: 'p_confirm' }, async ({ h, props, ui, rerender }) => {
    const presetDrawer = ui.container.querySelector('.wf-lib-dialog')!
    await actClick(presetDrawer.querySelector<HTMLElement>('[aria-label="置顶预设"]')!)
    await actClick(exactButton(presetDrawer, '保存'))
    await flushAct()
    const pinIn = h.log.actions.find((a) => a.actionId === 'preset_save')?.input as { pinned?: boolean; overwrite?: boolean }
    assert.deepEqual([pinIn?.pinned, pinIn?.overwrite], [true, true])

    await rerender({ run: nodeRun.id })
    await clickOverflowMenuItem(ui.container.querySelector('.wf-run-dialog')!, ui.container, '更多操作', '改参重跑')
    await rerender()
    assert.deepEqual([props.params['wf'], props.params['run'], ui.container.querySelector<HTMLInputElement>('.wf-lib-dialog input[placeholder*="例如"]')?.value], ['release', undefined, '/srv/app'])

    const fileInput = ui.container.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(fileInput, 'files', { value: [new File(['export const meta = { name: "release", description: "v2" }\nreturn { ok: true }'], 'release.js', { type: 'text/javascript' })], configurable: true })
    await act(async () => { fileInput.dispatchEvent(new Event('change', { bubbles: true })) })
    await flushAct()
    assert.equal(saveCalls.length, 1)
    assert.ok(saveCalls[0]?.overwrite === undefined && /覆盖已有工作流/.test(ui.container.textContent ?? ''))
    await actClick(exactButton(ui.container, '确认覆盖'))
    await flushAct()
    assert.equal(saveCalls.length, 2)
    assert.equal(saveCalls[1]?.overwrite, true)
  })

  const historicalRun = makeWfRun('wf_hist_1', 'old-job', { status: 'completed', createdAt: 100, updatedAt: 200 })
  const failedRun = makeWfRun('wf_fail_unread', 'broken-job', { status: 'failed', createdAt: 300, updatedAt: 400, error: 'boom' })
  await mountLibrary({
    pluginDocs: { 'builtin:workflow/runs-signal': { rev: 1, runningCount: 0, standaloneRunningCount: 0, tone: 'neutral', updatedAt: 400, activityItems: [{ id: 'wf_fail_unread', title: 'broken-job', subtitle: 'boom', statusTone: 'failed', statusLabel: { en: 'Failed', 'zh-CN': '执行失败' } }] } },
    onAction: (_p, id, input) => id === 'list' ? { workflows: [] } : id === 'inspect' ? { run: (input as { runId?: string }).runId === 'wf_fail_unread' ? failedRun : historicalRun } : id === 'mark_read' ? { cleared: 1 } : undefined,
  }, { tab: 'runs', run: 'wf_hist_1' }, async ({ h, rerender }) => {
    assert.equal(h.log.actions.filter((a) => a.actionId === 'mark_read').length, 0)
    await rerender({ tab: 'runs', run: 'wf_fail_unread' }, 2)
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'mark_read').map((a) => a.input), [{ runId: 'wf_fail_unread' }])
  })
})

test('已保存工作流：未完成的日期分组可切换为 JSON 并继续编辑，启动只发送显式参数', async () => {
  await mountLibrary({ onAction: singleWorkflowActions('report-period', 'Report period', {
    type: 'object', required: ['period'], properties: {
      period: { type: 'object', title: 'Period', required: ['start', 'end'], properties: {
        start: { type: 'string', title: 'Start', format: 'date' }, end: { type: 'string', title: 'End', format: 'date' },
      } },
      timezone: { type: 'string', default: 'Asia/Shanghai' },
    },
  }, 'wf_report_period') }, { wf: 'report-period' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-dialog')!
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Start"]')!, '2026-03-01')
    await actClick(buttonByText(drawer, 'JSON'))
    const json = drawer.querySelector<HTMLTextAreaElement>('textarea.wf-lib-args-input')!
    assert.deepEqual(JSON.parse(json.value), { period: { start: '2026-03-01' } })
    await actSetValue(json, '{"period":{"start":"2026-03-01","end":"2026-03-31"}}')
    await actClick(buttonByText(drawer, 'Form'))
    assert.equal(drawer.querySelector<HTMLInputElement>('input[aria-label="Start"]')?.value, '2026-03-01')
    await actClick(submitRunButton(drawer))
    assert.deepEqual(h.log.actions.find(({ actionId }) => actionId === 'run')?.input, {
      name: 'report-period', args: { period: { start: '2026-03-01', end: '2026-03-31' } },
    })
  })
})
