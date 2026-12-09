/**
 * builtin:workflow 工作流库 client 测试（真实 esbuild 编译产物）：
 * - 纯逻辑（parsers.ts / args-form-model.ts）：parseSavedWorkflowList / parseWorkflowDetail /
 *   parseWorkflowRunList / filterWorkflowRuns / buildDiscussRunPrompt / schema 表单推导与校验；
 * - DOM 交互（WorkflowLibraryScreen）：
 *   1. Definitions | Runs 顶栏 SegmentedControl 切换 + SearchBox 搜索；
 *   2. 抽屉三 Tab（Run | Runs | Source）：默认 Standalone（0 会话亦可运行）、Bind to Conversation
 *      （0 会话禁用 Run）、Source 只读源码（0 textarea）、ConfirmDialog 两步确认删除；
 *   3. inputSchema 表单填参 + 独立发起运行 -> 自动切入 WorkflowRunDrawer（runs-signal 实时刷新、
 *      待审批 Ask 跳转抽屉、Abort/Resume、“带结果进对话” create+send+openScreen）；
 *   4. Runs 页签筛选与 standalone 失败批量恢复。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { NodeInfo, Profile, ScreenProps } from '@helmx/protocol'
import type { WorkflowPresetView, WorkflowRunSummary } from '../src/contracts.js'
import {
  React,
  act,
  createWorkflowHostHarness,
  importWorkflowArgsFormModel,
  importWorkflowClientModule,
  importWorkflowParsers,
  makeConvSummary,
  mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const p = await importWorkflowParsers()
const formModel = await importWorkflowArgsFormModel()
const mod = await importWorkflowClientModule('library.tsx', undefined, { realHooks: true })
const WorkflowLibraryScreen = mod['WorkflowLibraryScreen'] as (
  props: ScreenProps & { inlineDrawer?: boolean },
) => React.ReactElement

const RELEASE_INPUT_SCHEMA = {
  type: 'object',
  required: ['env'],
  properties: {
    env: { type: 'string', enum: ['staging', 'prod'], description: '发布环境' },
    tag: { type: 'string', default: 'v1.0.0', description: '版本标签' },
    dryRun: { type: 'boolean', default: false, description: '演练模式' },
    retries: { type: 'integer', default: 2 },
  },
}

const LIST_RAW = {
  workflows: [
    {
      name: 'release',
      description: '发布流程：检查并发布',
      whenToUse: '发版时',
      updatedAt: 1_700_000_123_456,
      size: 4096,
      phases: [{ title: '检查' }, { title: '发布', detail: '执行发布' }],
      inputSchema: RELEASE_INPUT_SCHEMA,
      path: '/data/workflows/release.js',
    },
    { name: 'audit', description: '审计流程', updatedAt: 1_700_000_000_000, size: 1024 },
    { name: 'broken', updatedAt: 1, size: 2, metadataError: 'meta.name is required' },
  ],
}

const GET_RESULT = {
  workflow: {
    name: 'release',
    description: '发布流程：检查并发布',
    updatedAt: 1_700_000_123_456,
    size: 4096,
    inputSchema: RELEASE_INPUT_SCHEMA,
    script: 'export const meta = { name: "release", description: "发布" }\nreturn 1',
  },
}

// ---------------------------------------------------------------------------
// 纯逻辑：列表/详情/运行/参数/筛选/修改请求/带结果进对话/Schema 表单推导
// ---------------------------------------------------------------------------

test('parseSavedWorkflowList：updatedAt/size 必需非负安全整数，捕获 inputSchema 并拒绝非法条目', () => {
  const parsed = p.parseSavedWorkflowList(LIST_RAW)
  assert.ok(parsed !== undefined)
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0]!.updatedAt, 1_700_000_123_456)
  assert.equal(parsed[0]!.size, 4096)
  assert.ok(parsed[0]!.inputSchema !== undefined)
  assert.equal(parsed[2]!.metadataError, 'meta.name is required')

  const without = (key: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const first = { ...(LIST_RAW.workflows[0] as Record<string, unknown>), ...extra }
    delete first[key]
    return { workflows: [first] }
  }
  assert.equal(p.parseSavedWorkflowList(without('updatedAt')), undefined)
  assert.equal(p.parseSavedWorkflowList(without('size')), undefined)
  assert.equal(p.parseSavedWorkflowList(without('updatedAt', { updatedAt: -1 })), undefined)
  assert.equal(p.parseSavedWorkflowList(without('size', { size: 1.5 })), undefined)
  assert.equal(p.parseSavedWorkflowList({ workflows: [{ name: 'ok', updatedAt: 1, size: 1 }, 42] }), undefined)
})

test('parseWorkflowDetail / filterSavedWorkflows / buildWorkflowEditRequest / parseWorkflowRunList / buildDiscussRunPrompt', () => {
  const detail = p.parseWorkflowDetail(GET_RESULT)
  assert.ok(detail !== undefined)
  assert.equal(detail.name, 'release')
  assert.match(detail.script, /export const meta/)

  const entry = LIST_RAW.workflows[0] as Record<string, unknown>
  assert.equal(p.parseWorkflowDetail({ workflow: entry }), undefined)
  assert.equal(p.parseWorkflowDetail({ workflow: { ...entry, script: '' } }), undefined)
  assert.equal(p.parseWorkflowDetail(undefined), undefined)

  const items = p.parseSavedWorkflowList(LIST_RAW)!
  assert.deepEqual(p.filterSavedWorkflows(items, '发版').map((i) => i.name), ['release'])
  assert.deepEqual(p.filterSavedWorkflows(items, 'audit').map((i) => i.name), ['audit'])

  const en = p.buildWorkflowEditRequest('release', { description: '发布流程' }, 'en')
  assert.match(en, /release/)
  assert.match(en, /`get`/)
  assert.match(en, /`save`/)
  assert.match(en, /Current description: 发布流程/)
  const zh = p.buildWorkflowEditRequest('release', { description: '发布流程' }, 'zh-CN')
  assert.match(zh, /当前描述：发布流程/)

  const runsRaw = {
    runs: [
      {
        id: 'wf_r1',
        name: 'release',
        savedName: 'release',
        status: 'completed',
        createdAt: 100,
        updatedAt: 200,
        cwd: '/repo/a',
        result: { ok: true },
      },
      {
        id: 'wf_r2',
        name: 'audit',
        conversationId: 5,
        status: 'failed',
        createdAt: 300,
        updatedAt: 400,
        error: 'boom',
        skillSource: { skillId: 'sec-audit', path: 'workflows/audit.js' },
      },
    ],
  }
  const parsedRuns = p.parseWorkflowRunList(runsRaw)
  assert.ok(parsedRuns !== undefined && parsedRuns.length === 2)
  assert.equal(p.parseWorkflowRunList({ runs: [{ id: '', name: 'x', status: 'running', createdAt: 1, updatedAt: 1 }] }), undefined)
  assert.deepEqual(p.filterWorkflowRuns(parsedRuns, '/repo/a').map((r) => r.id), ['wf_r1'])
  assert.deepEqual(p.filterWorkflowRuns(parsedRuns, '#5').map((r) => r.id), ['wf_r2'])
  assert.deepEqual(p.filterWorkflowRuns(parsedRuns, 'sec-audit/workflows/audit.js').map((r) => r.id), ['wf_r2'])

  const parsedSave = p.parseWorkflowSaveResult({
    created: true,
    workflow: {
      name: 'imported',
      description: 'Imported flow',
      updatedAt: 1_700_000_000_000,
      size: 256,
    },
  })
  assert.ok(parsedSave !== undefined)
  assert.equal(parsedSave.created, true)
  assert.equal(parsedSave.workflow.name, 'imported')
  assert.equal(p.parseWorkflowSaveResult({ created: 'yes', workflow: {} }), undefined)

  const promptZh = p.buildDiscussRunPrompt(parsedRuns[0]!, 'zh-CN')
  assert.match(promptZh, /wf_r1/)
  assert.match(promptZh, /"ok": true/)
  assert.match(promptZh, /\/repo\/a/)
})

test('args-form-model：schema 表单提取、必填/整数校验及 Form <-> JSON 互转', () => {
  const { supported, fields } = formModel.extractSchemaFormFields(RELEASE_INPUT_SCHEMA)
  assert.equal(supported, true)
  assert.deepEqual(fields.map((f) => f.kind), ['enum', 'string', 'boolean', 'integer'])

  const init = formModel.buildInitialFormState(fields)
  const missingReq = formModel.compileFormValuesToArgs(fields, init.values, init.touched, 'en')
  assert.equal(missingReq.ok, false)
  if (!missingReq.ok) assert.ok(typeof missingReq.fieldErrors['env'] === 'string')

  const valid = formModel.compileFormValuesToArgs(
    fields,
    { ...init.values, env: 'opt:1', dryRun: true, retries: '3' },
    { ...init.touched, env: true, dryRun: true, retries: true },
    'en',
  )
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(valid.args, { env: 'prod', tag: 'v1.0.0', dryRun: true, retries: 3 })
  }

  const badInt = formModel.compileFormValuesToArgs(
    fields,
    { ...init.values, env: 'opt:0', retries: '1.5' },
    { ...init.touched, env: true, retries: true },
    'en',
  )
  assert.equal(badInt.ok, false)

  const jsonStr = formModel.serializeFormValuesToJson(
    fields,
    { ...init.values, env: 'opt:0', retries: '4' },
    { ...init.touched, env: true, retries: true },
  )
  const back = formModel.hydrateFormValuesFromJson(fields, jsonStr)
  assert.equal(back.ok, true)
  if (back.ok) {
    assert.equal(back.values['env'], 'opt:0')
    assert.equal(back.values['retries'], '4')
  }

  // Rich schema fields: multi-enum, string-list, number bounds, model/node/profile, allowsUnsetChoice
  const richSchema = {
    type: 'object',
    required: ['model'],
    properties: {
      scopes: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, minItems: 1, default: ['test'] },
      paths: { type: 'array', items: { type: 'string' }, default: ['src'] },
      workers: { type: 'integer', minimum: 1, maximum: 8 },
      model: { type: 'string', format: 'model' },
      node: { type: 'string', format: 'node', default: 'local' },
      profile: { type: 'string', format: 'profile' },
      repoDir: { type: 'string', format: 'directory' },
      env: { type: 'string', enum: ['dev', 'prod'], default: 'dev' },
    },
  }
  const rich = formModel.extractSchemaFormFields(richSchema)
  assert.deepEqual(
    rich.fields.map((f) => f.kind),
    ['multi-enum', 'string-list', 'integer', 'model', 'node', 'profile', 'directory', 'enum'],
  )
  assert.deepEqual(
    formModel.toSchemaFieldSpec(rich.fields.find((f) => f.key === 'repoDir')!, undefined, 'gpu-1'),
    { kind: 'directory', nodeId: 'gpu-1' },
  )
  // Defaulted non-empty fields do not allow fake "(unset)" option; optional without default allows unset
  assert.equal(formModel.allowsUnsetChoice(rich.fields.find((f) => f.key === 'node')!), false)
  assert.equal(formModel.allowsUnsetChoice(rich.fields.find((f) => f.key === 'env')!), false)
  assert.equal(formModel.allowsUnsetChoice(rich.fields.find((f) => f.key === 'profile')!), true)

  const richInit = formModel.buildInitialFormState(rich.fields)
  assert.deepEqual(richInit.values['scopes'], ['test'])
  assert.deepEqual(richInit.values['paths'], ['src'])

  // Range & minItems validation
  const outOfRange = formModel.compileFormValuesToArgs(
    rich.fields,
    { ...richInit.values, model: 'openai/gpt-5', workers: '99', scopes: [] },
    { ...richInit.touched, model: true, workers: true, scopes: true },
    'en',
  )
  assert.equal(outOfRange.ok, false)
  if (!outOfRange.ok) {
    assert.match(outOfRange.fieldErrors['workers'] ?? '', /between 1 and 8/)
    assert.match(outOfRange.fieldErrors['scopes'] ?? '', /at least 1/)
  }

  // Valid compilation trims string-list blank lines & omits blank optional number
  const richValid = formModel.compileFormValuesToArgs(
    rich.fields,
    { ...richInit.values, model: 'openai/gpt-5', paths: [' a ', '', '  b  '], profile: 'ops', repoDir: '/srv/repo' },
    { ...richInit.touched, model: true, paths: true, profile: true, repoDir: true },
    'en',
  )
  assert.equal(richValid.ok, true)
  if (richValid.ok) {
    assert.deepEqual(richValid.args, {
      scopes: ['test'],
      paths: ['a', 'b'],
      model: 'openai/gpt-5',
      node: 'local',
      profile: 'ops',
      repoDir: '/srv/repo',
      env: 'dev',
    })
  }

  // Honest hydrateFormValuesFromJson: rejects unknown keys and incompatible types; keeps unlisted string refs
  const unknownHydrate = formModel.hydrateFormValuesFromJson(rich.fields, '{"extraField": 1}')
  assert.equal(unknownHydrate.ok, false)
  if (!unknownHydrate.ok) assert.equal(unknownHydrate.reason, 'unknown_keys')

  const badTypeHydrate = formModel.hydrateFormValuesFromJson(rich.fields, '{"workers": "not-a-num"}')
  assert.equal(badTypeHydrate.ok, false)
  if (!badTypeHydrate.ok) assert.equal(badTypeHydrate.reason, 'incompatible_value')

  const badDirHydrate = formModel.hydrateFormValuesFromJson(rich.fields, '{"repoDir": 123}')
  assert.equal(badDirHydrate.ok, false)
  if (!badDirHydrate.ok) assert.equal(badDirHydrate.reason, 'incompatible_value')

  const unlistedHydrate = formModel.hydrateFormValuesFromJson(
    rich.fields,
    '{"env": "canary", "node": "ghost-node", "repoDir": "/data/proj", "scopes": ["test", "legacy"]}',
  )
  assert.equal(unlistedHydrate.ok, true)
  if (unlistedHydrate.ok) {
    assert.equal(unlistedHydrate.values['env'], 'canary')
    assert.equal(unlistedHydrate.values['node'], 'ghost-node')
    assert.equal(unlistedHydrate.values['repoDir'], '/data/proj')
    assert.deepEqual(unlistedHydrate.values['scopes'], ['test', 'legacy'])
  }
})

test('args-form-model：format: file 分类、表单编译与 JSON 水合校验', () => {
  const schema = {
    type: 'object',
    required: ['configFile'],
    properties: {
      configFile: { type: 'string', format: 'file', title: '配置文件', description: '/srv/app/config.json' },
      envFile: { type: 'string', format: 'file' },
    },
  }
  const extracted = formModel.extractSchemaFormFields(schema)
  assert.equal(extracted.supported, true)
  assert.equal(extracted.fields.length, 2)
  assert.equal(extracted.fields[0]?.kind, 'file')
  assert.equal(extracted.fields[1]?.kind, 'file')
  assert.deepEqual(formModel.toSchemaFieldSpec(extracted.fields[0]!, 'en', 'gpu-1'), {
    kind: 'file',
    nodeId: 'gpu-1',
  })

  const state = formModel.buildInitialFormState(extracted.fields)
  const missingReq = formModel.compileFormValuesToArgs(extracted.fields, state.values, state.touched, 'en')
  assert.equal(missingReq.ok, false)

  const compiled = formModel.compileFormValuesToArgs(
    extracted.fields,
    { configFile: '/srv/app/config.json', envFile: '' },
    { configFile: true, envFile: false },
    'en',
  )
  assert.equal(compiled.ok, true)
  if (compiled.ok) {
    assert.deepEqual(compiled.args, { configFile: '/srv/app/config.json' })
  }

  const badHydrate = formModel.hydrateFormValuesFromJson(extracted.fields, '{"configFile": 42}')
  assert.equal(badHydrate.ok, false)

  const hydrated = formModel.hydrateFormValuesFromJson(
    extracted.fields,
    '{"configFile": "/srv/app/prod.json", "envFile": "/srv/app/.env"}',
  )
  assert.equal(hydrated.ok, true)
  if (hydrated.ok) {
    assert.equal(hydrated.values['configFile'], '/srv/app/prod.json')
    assert.equal(hydrated.values['envFile'], '/srv/app/.env')
  }

  // Non-object schemas are rejected honestly by the shared engine
  assert.equal(formModel.extractSchemaFormFields({ type: 'string', properties: { a: { type: 'string' } } }).supported, false)
  assert.equal(formModel.extractSchemaFormFields({ properties: { a: { type: 'string' } } }).supported, false)
})

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function makeScreenProps(initial: Record<string, string> = {}) {
  const params: Record<string, string> = { ...initial }
  const setParamsCalls: Array<Record<string, string | undefined>> = []
  const setParamsRecords: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
  return {
    pluginId: 'builtin:workflow',
    screenId: 'library',
    isSplit: false,
    get params() {
      return { ...params }
    },
    setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
      setParamsCalls.push(patch)
      setParamsRecords.push({ patch, options })
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete params[k]
        else params[k] = v
      }
    },
    setParamsCalls,
    setParamsRecords,
  }
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `应存在含「${text}」的按钮（实得：${buttons.map((b) => b.textContent).join(' | ')}）`)
  return found
}

function exactButton(scope: ParentNode, label: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').trim() === label)
  assert.ok(found !== undefined, `应存在精确文本「${label}」的按钮（实得：${buttons.map((b) => b.textContent).join(' | ')}）`)
  return found
}

function submitRunButton(scope: ParentNode): HTMLButtonElement {
  const btn =
    (scope.querySelector('.wf-lib-run-actions button[data-action="run"]') as HTMLButtonElement | null) ??
    (scope.querySelector('.wf-lib-run-actions button') as HTMLButtonElement | null)
  assert.ok(btn !== null, '应存在 Run 提交按钮')
  return btn
}

function activateTab(btn: HTMLElement): void {
  btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
  btn.click()
}

function setControlledValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, value)
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(key !== undefined)
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  ;(props['onChange'] as (ev: { target: HTMLInputElement; currentTarget: HTMLInputElement }) => void)({
    target: input,
    currentTarget: input,
  })
}

// ---------------------------------------------------------------------------
// DOM 交互：WorkflowLibraryScreen（Definitions | Runs / Drawer / RunDrawer）
// ---------------------------------------------------------------------------

test('工作流库 Screen：List + ListRow 渲染元数据与参数徽章；点击回写 wf；深链 q 恢复搜索', async () => {
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_plugin, actionId) => (actionId === 'list' ? LIST_RAW : undefined),
  })
  const props = makeScreenProps()
  const ui = h.mountNode(e(WorkflowLibraryScreen, props))
  try {
    await act(async () => {})
    const rows = [...ui.container.querySelectorAll('.helmx-list-row[data-workflow-name]')] as HTMLElement[]
    const triggers = [...ui.container.querySelectorAll('button.helmx-list-row-trigger')] as HTMLButtonElement[]
    assert.equal(rows.length, 3, '所有条目复用 ListRow 容器')
    assert.equal(triggers.length, 3, '每行具备独立原生 button 主触发器')
    assert.ok(ui.container.querySelector('.screen-toolbar-bar .search-box-toolbar.search-box-sm') !== null, '使用统一 28px 工具栏搜索框')
    assert.match(ui.container.textContent!, /Workflow Library/)
    assert.match(ui.container.textContent!, /发布流程/)
    assert.match(ui.container.textContent!, /4 params/)
    assert.match(ui.container.textContent!, /Metadata error: meta\.name is required/)
    assert.ok(document.body.querySelector('.wf-lib-drawer') === null)

    await act(async () => { triggers[0]!.click() })
    assert.deepEqual(props.setParamsCalls.filter((x) => 'wf' in x), [{ wf: 'release' }])
    assert.deepEqual(
      props.setParamsRecords.filter((r) => 'wf' in r.patch),
      [{ patch: { wf: 'release' }, options: { push: true } }],
      '从列表点选工作流必须传 { push: true }，使移动端后退可关抽屉',
    )

    const staleProps = makeScreenProps({ wf: 'deleted-wf' })
    ui.rerender(e(WorkflowLibraryScreen, staleProps))
    await act(async () => {})
    const staleTriggers = [...ui.container.querySelectorAll('button.helmx-list-row-trigger')] as HTMLButtonElement[]
    await act(async () => { staleTriggers[0]!.click() })
    assert.deepEqual(
      staleProps.setParamsRecords.at(-1),
      { patch: { wf: 'release' }, options: { push: true } },
    )

    const qProps = makeScreenProps({ q: 'audit' })
    ui.rerender(e(WorkflowLibraryScreen, qProps))
    await act(async () => {})
    const search = ui.container.querySelector('input[aria-label="Search workflow library"]') as HTMLInputElement | null
    assert.ok(search !== null)
    assert.equal(search.value, 'audit')
    assert.equal(ui.container.querySelectorAll('.helmx-list-row[data-workflow-name]').length, 1)
  } finally {
    ui.unmount()
  }
})

test('详情抽屉：默认 Standalone 0 会话亦可运行；Bind 模式空会话禁用；Source Tab 只读无 textarea；切换重置草稿并两步删除', async () => {
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_plugin, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'get') {
        const name = (input as { name?: string }).name
        if (name === 'audit') {
          return {
            workflow: {
              name: 'audit',
              description: '审计流程',
              updatedAt: 1_700_000_000_000,
              size: 1024,
              script: 'export const meta = { name: "audit", description: "审计流程" }\nreturn 2',
            },
          }
        }
        return GET_RESULT
      }
      if (actionId === 'delete') return { deleted: true, name: 'release', path: '/data/workflows/release.js' }
      return undefined
    },
  })
  const props = makeScreenProps({ wf: 'release' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    const drawer = ui.container.querySelector('.wf-lib-drawer') as HTMLElement | null
    assert.ok(drawer !== null, 'wf 深链直开详情抽屉')
    assert.deepEqual(h.log.actions.find((c) => c.actionId === 'get')?.input, { name: 'release' })
    assert.equal(drawer.querySelectorAll('textarea').length, 0, '抽屉不得提供源码编辑器')

    // 默认 Standalone 模式：即使 0 会话，Run 按钮仍必须可用
    assert.equal(submitRunButton(drawer).disabled, false, 'Standalone 默认模式下 0 会话不禁用 Run')

    // 切到 Bind to conversation 模式：0 会话时禁用 Run
    await act(async () => { buttonByText(drawer, 'Bind to conversation').click() })
    assert.equal(submitRunButton(drawer).disabled, true, '绑定会话模式在无顶层会话时禁用 Run')
    await act(async () => { buttonByText(drawer, 'Standalone').click() })

    // 切到 JSON 参数模式写入非法草稿，再切换 wf 到 audit，验证草稿重置
    await act(async () => { buttonByText(drawer, 'JSON').click() })
    const argsInput = drawer.querySelector('.wf-lib-args-input') as HTMLInputElement
    assert.ok(argsInput !== null)
    await act(async () => { setControlledValue(argsInput, '{oops}') })
    assert.equal(argsInput.value, '{oops}')

    const auditProps = makeScreenProps({ wf: 'audit' })
    ui.rerender(e(WorkflowLibraryScreen, { ...auditProps, inlineDrawer: true }))
    await act(async () => {})
    const auditArgs = ui.container.querySelector('.wf-lib-drawer .wf-lib-args-input') as HTMLInputElement
    assert.equal(auditArgs.value, '', '切换工作流后 args 草稿清空不串行')

    // 切回 release -> 切到 Source Tab 验证只读源码展示，再走 ConfirmDialog 两步删除
    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    await act(async () => {})
    const drawer2 = ui.container.querySelector('.wf-lib-drawer')!
    await act(async () => { activateTab(exactButton(drawer2, 'Source')) })
    assert.match(drawer2.textContent!, /export const meta = \{ name: "release"/)
    assert.equal(drawer2.querySelectorAll('textarea').length, 0, 'Source Tab 仍不得含 textarea')

    await act(async () => { exactButton(drawer2, 'Delete').click() })
    assert.equal(h.log.actions.filter((c) => c.actionId === 'delete').length, 0, '第一步仅打开确认框不删除')
    assert.match(ui.container.textContent!, /Delete saved workflow "release"\?/)

    const confirmDialog = ui.container.querySelector('[role="alertdialog"], .confirm-dialog, .helmx-dialog') ?? ui.container
    const deleteBtns = [...confirmDialog.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete')
    await act(async () => { deleteBtns.at(-1)!.click() })
    await act(async () => {})
    assert.deepEqual(h.log.actions.find((c) => c.actionId === 'delete')?.input, { name: 'release' })
    assert.ok(h.log.notices.some((n) => n.message.includes('Deleted workflow release')))
    assert.ok(h.log.actions.filter((c) => c.actionId === 'list').length >= 2, '删除后重新加载列表')
    assert.ok(props.setParamsCalls.some((x) => x['wf'] === undefined), '删除后清理 wf 深链参数')
    assert.deepEqual(
      props.setParamsRecords.filter((r) => r.patch['wf'] === undefined).at(-1),
      { patch: { wf: undefined }, options: undefined },
      '关闭/删除清理抽屉参数走 replace 而非 push',
    )
  } finally {
    ui.unmount()
  }
})

test('Standalone 全链路：表单填参 -> 提交运行 -> 切入 RunDrawer -> runs-signal 刷新 -> Ask 审批跳转 -> 带结果进对话', async () => {
  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true },
    { id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu-1' },
  ]
  const profiles: Profile[] = [
    { id: 'ops', name: 'Ops Engineer' },
  ]
  const initialRun: WorkflowRunSummary = {
    id: 'wf_std_1',
    name: 'audit',
    savedName: 'audit',
    nodeId: 'gpu-box',
    cwd: '/srv/app',
    profileId: 'ops',
    carrierConversationId: 41,
    status: 'running',
    createdAt: 1000,
    updatedAt: 1100,
    nodes: [{ id: 'step-0', kind: 'agent', label: 'Inspect repo', status: 'running', conversationId: 42, startedAt: 1005 }],
  }
  const settledRun: WorkflowRunSummary = {
    ...initialRun,
    status: 'completed',
    updatedAt: 2000,
    result: 'Audit finished cleanly',
    hasResult: true,
    nodes: [{ id: 'step-0', kind: 'agent', label: 'Inspect repo', status: 'done', conversationId: 42, startedAt: 1005, settledAt: 1990 }],
  }

  let inspectCalls = 0
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [
      makeConvSummary(41, { title: '[workflow] audit', ownedBy: 'helmx', pendingAskCount: 0 }),
      makeConvSummary(42, { title: 'Inspect repo', ownedBy: 'helmx', parentConversationId: 41, pendingAskCount: 1 }),
    ],
    nodes,
    profiles,
    locale: 'en',
    pluginDocs: {
      'builtin:workflow/runs-signal': { rev: 1, runningCount: 1, standaloneRunningCount: 1, tone: 'accent', updatedAt: 1100 },
    },
    onAction: (pluginId, actionId, input) => {
      if (pluginId === 'builtin:workflow' && actionId === 'list') {
        return { workflows: [{ name: 'audit', description: 'Run audit', updatedAt: 1, size: 100, inputSchema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string' }, fix: { type: 'boolean', default: true } } } }] }
      }
      if (pluginId === 'builtin:workflow' && actionId === 'get') {
        return { workflow: { name: 'audit', description: 'Run audit', updatedAt: 1, size: 100, script: 'export const meta = { name: "audit", description: "d" }\nreturn 1' } }
      }
      if (pluginId === 'builtin:workflow' && actionId === 'run') {
        return { run: initialRun }
      }
      if (pluginId === 'builtin:workflow' && actionId === 'inspect') {
        inspectCalls++
        return { run: inspectCalls === 1 ? initialRun : settledRun }
      }
      if (pluginId === 'core:conversations' && actionId === 'create') {
        return makeConvSummary(99, { title: String((input as { title?: string }).title ?? 'new'), ownedBy: 'human' })
      }
      if (pluginId === 'core:conversations' && actionId === 'send') {
        return { submissionId: 777 }
      }
      return undefined
    },
  })

  const props = makeScreenProps({ wf: 'audit' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})

    const drawer = ui.container.querySelector('.wf-lib-drawer')!
    // 填入 CWD + 必填表单字段 branch（未填时点击 Run 会本地拦截，不发 action）
    await act(async () => { submitRunButton(drawer).click() })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'run').length, 0, '必填 schema 字段缺失时阻止提交')
    assert.match(drawer.textContent!, /branch is required/)

    const inputs = [...drawer.querySelectorAll('input[type="text"]')] as HTMLInputElement[]
    const cwdInput = inputs.find((i) => i.placeholder.includes('/path/to/repo'))!
    const branchInput = inputs.find((i) => i !== cwdInput)!
    await act(async () => { setControlledValue(cwdInput, '/srv/app') })
    await act(async () => { setControlledValue(branchInput, 'main') })

    await act(async () => { submitRunButton(drawer).click() })
    await act(async () => {})

    const runCall = h.log.actions.find((a) => a.pluginId === 'builtin:workflow' && a.actionId === 'run')
    assert.ok(runCall !== undefined)
    assert.deepEqual(runCall.input, {
      name: 'audit',
      cwd: '/srv/app',
      args: { branch: 'main', fix: true },
    }, 'Standalone 运行必须省略 conversationId 并携带表单 args 与 cwd')
    assert.equal(props.params['run'], 'wf_std_1', '启动后自动切入 WorkflowRunDrawer (?run=...)')

    // 重渲染反映 ?run=wf_std_1，验证 pendingAsk 审批提示跳转 & runs-signal 刷新终态
    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    await act(async () => {})
    const runDrawer = ui.container.querySelector('.wf-run-drawer')!
    assert.ok(runDrawer !== null)
    assert.match(runDrawer.textContent!, /Approval required in child agent/)
    await act(async () => { buttonByText(runDrawer, 'Review & approve').click() })
    assert.deepEqual(h.log.drawers, [42], '点击审批跳转子会话 42 抽屉')

    // 推送 runs-signal 新 rev -> RunDrawer 自动再拉 inspect 并展示终态结果 + “带结果进对话”
    h.setPluginDoc('builtin:workflow/runs-signal', {
      rev: 2,
      runningCount: 0,
      standaloneRunningCount: 0,
      tone: 'neutral',
      updatedAt: 2000,
    })
    await act(async () => {})
    assert.match(runDrawer.textContent!, /Audit finished cleanly/)

    const discussBtn = buttonByText(runDrawer, 'Discuss result')
    await act(async () => { discussBtn.click() })
    await act(async () => {})

    const createCall = h.log.actions.find((a) => a.pluginId === 'core:conversations' && a.actionId === 'create')
    const sendCall = h.log.actions.find((a) => a.pluginId === 'core:conversations' && a.actionId === 'send')
    assert.deepEqual(createCall?.input, {
      title: 'audit (wf_std_1)',
      nodeId: 'gpu-box',
      cwd: '/srv/app',
      profileId: 'ops',
    })
    assert.equal((sendCall?.input as { conversationId?: number }).conversationId, 99)
    assert.match((sendCall?.input as { text?: string }).text ?? '', /Audit finished cleanly/)
    assert.deepEqual(h.log.screens, ['conversation:99'])
  } finally {
    ui.unmount()
  }
})

test('Runs 页签：筛选 standalone 运行并执行失败批量恢复', async () => {
  const runsPayload: WorkflowRunSummary[] = [
    {
      id: 'wf_fail_std',
      name: 'nightly',
      status: 'failed',
      resumable: true,
      createdAt: 100,
      updatedAt: 200,
      error: 'timeout',
    },
    {
      id: 'wf_conv_done',
      name: 'helper',
      conversationId: 3,
      status: 'completed',
      createdAt: 50,
      updatedAt: 90,
    },
  ]

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return { workflows: [] }
      if (actionId === 'runs') {
        const { standalone } = (input ?? {}) as { standalone?: boolean }
        return {
          runs: standalone === true ? runsPayload.filter((r) => r.conversationId === undefined) : runsPayload,
        }
      }
      if (actionId === 'resume_failed') {
        return { resumed: [{ id: 'wf_new_1' }], skipped: [] }
      }
      return undefined
    },
  })

  const props = makeScreenProps()
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    // 切换顶栏 SegmentedControl 到 Runs
    await act(async () => { buttonByText(ui.container, 'Runs').click() })
    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    await act(async () => {})

    assert.equal(props.params['tab'], 'runs')
    assert.equal(ui.container.querySelectorAll('.helmx-list-row[data-run-id]').length, 2)

    // 筛选 Standalone
    const filterBar = ui.container.querySelector('.wf-runs-filter-bar')!
    await act(async () => { buttonByText(filterBar, 'Standalone').click() })
    await act(async () => {})
    const runsCall = h.log.actions.filter((a) => a.actionId === 'runs').at(-1)
    assert.deepEqual(runsCall?.input, { limit: 100, standalone: true })
    assert.equal(ui.container.querySelectorAll('.helmx-list-row[data-run-id]').length, 1)

    // 点击批量恢复失败
    await act(async () => { buttonByText(filterBar, 'Resume failed (1)').click() })
    await act(async () => {})
    const batchCall = h.log.actions.find((a) => a.actionId === 'resume_failed')
    assert.deepEqual(batchCall?.input, { standalone: true })
  } finally {
    ui.unmount()
  }
})

test('buildWorkflowRunTargetOptions：仅列顶层会话按 updatedAt 降序', () => {
  const opts = p.buildWorkflowRunTargetOptions([
    makeConvSummary(1, { title: '旧会话', updatedAt: 10 }),
    makeConvSummary(2, { title: '子会话', parentConversationId: 1, updatedAt: 99 }),
    makeConvSummary(3, { title: '新会话', updatedAt: 50 }),
  ])
  assert.deepEqual(opts.map((o) => o.value), ['3', '1'])
})

test('Runs 列表与 RunDrawer 统一排序及共享详情结构（blocked > running > 时间倒序；阶段灯与复制结果）', async () => {
  const blockedChild = makeConvSummary(41, {
    parentConversationId: 2,
    status: 'blocked',
    pendingAskCount: 1,
    title: '审批中节点',
  })
  const runsPayload: WorkflowRunSummary[] = [
    {
      id: 'wf_old_fail',
      name: 'release',
      savedName: 'release',
      status: 'failed',
      error: 'step 1 failed',
      createdAt: 100,
      updatedAt: 200,
    },
    {
      id: 'wf_new_done',
      name: 'release',
      savedName: 'release',
      status: 'completed',
      createdAt: 300,
      updatedAt: 400,
      phases: [{ title: '构建' }],
      nodes: [{ id: 'n1', kind: 'agent', status: 'done', phaseTitle: '构建', label: '编译', output: 'ok' }],
      hasResult: true,
      result: '## 发布成功\n\n已部署至生产环境',
    },
    {
      id: 'wf_running',
      name: 'release',
      savedName: 'release',
      status: 'running',
      createdAt: 250,
      updatedAt: 350,
    },
    {
      id: 'wf_blocked',
      name: 'release',
      savedName: 'release',
      conversationId: 2,
      status: 'running',
      createdAt: 50,
      updatedAt: 90,
      nodes: [{ id: 'n_ask', kind: 'agent', status: 'running', conversationId: 41, label: '人工审批' }],
    },
  ]

  const h = createWorkflowHostHarness({
    conversationId: 2,
    conversations: [makeConvSummary(2), blockedChild],
    locale: 'en',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'get') return GET_RESULT
      if (actionId === 'runs') return { runs: runsPayload }
      if (actionId === 'inspect') {
        const targetId = (input as { runId?: string } | undefined)?.runId
        const found = runsPayload.find((r) => r.id === targetId)
        return found ? { run: found } : undefined
      }
      return undefined
    },
  })

  const props = makeScreenProps({ tab: 'runs' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    const listIds = [...ui.container.querySelectorAll('.helmx-list-row[data-run-id]')].map((el) =>
      el.getAttribute('data-run-id'),
    )
    assert.deepEqual(
      listIds,
      ['wf_blocked', 'wf_running', 'wf_new_done', 'wf_old_fail'],
      'Runs 页签与工作台同源：blocked > running > 新完成 > 旧失败',
    )

    // 切到 Definitions 打开 release 的 Runs Tab 同样遵循统一排序
    props.setParams({ tab: undefined, wf: 'release' })
    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    await act(async () => {})
    const libDrawer = ui.container.querySelector('.wf-lib-drawer')!
    await act(async () => { buttonByText(libDrawer, 'Runs').click() })
    await act(async () => {})
    const defRunIds = [...libDrawer.querySelectorAll('.helmx-list-row[data-run-id]')].map((el) =>
      el.getAttribute('data-run-id'),
    )
    assert.deepEqual(defRunIds, ['wf_blocked', 'wf_running', 'wf_new_done', 'wf_old_fail'])
    assert.ok(libDrawer.querySelector('.helmx-list-row[data-run-id] .helmx-list-row-leading .helmx-status-light') === null, 'Runs 行左侧不放 StatusLight')
    assert.equal(libDrawer.querySelectorAll('.helmx-list-row[data-run-id] .helmx-list-row-status .helmx-status-light').length, 4, 'Runs 行统一在右侧 status 槽渲染 StatusLight')

    // 点击新完成记录进入 RunDrawer，验证共享 WorkflowRunDetail 的阶段进度徽章与 CopyButton
    await act(async () => { libDrawer.querySelector<HTMLElement>('[data-run-id="wf_new_done"]')?.click() })
    ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    await act(async () => {})
    const runDrawer = ui.container.querySelector('.wf-run-drawer')!
    assert.ok(runDrawer !== null)
    assert.ok(runDrawer.querySelector('.primary-drawer-title .helmx-status-light') === null, 'RunDrawer 标题保持纯文本')
    assert.ok(runDrawer.querySelector('.primary-drawer-title-row .helmx-status-light') !== null, 'RunDrawer 状态灯位于 titleExtra 右端')
    const phaseHead = runDrawer.querySelector('.wf-phases .wf-phase-head')
    assert.ok(phaseHead !== null)
    assert.ok(phaseHead.querySelector('.badge') !== null, 'Drawer 使用共享阶段头展示 1/1 进度')
    assert.ok(phaseHead.lastElementChild?.classList.contains('helmx-status-light') === true, '阶段头 StatusLight 位于最右侧')
    assert.ok(runDrawer.querySelector('.wf-result-box .wf-result-actions button') !== null, 'Drawer 结果区渲染 CopyButton')
    assert.match(runDrawer.textContent ?? '', /已部署至生产环境/)
  } finally {
    ui.unmount()
  }
})

test('工作流库表单：渲染 ModelPickerControl / MultiSelect / Textarea / 节点与 Profile Select，并拦截 JSON 未知字段切回 Form', async () => {
  const richSchema = {
    type: 'object',
    properties: {
      model: { type: 'string', format: 'model', title: '执行模型' },
      targetNode: { type: 'string', format: 'node', title: '目标节点', default: 'local' },
      targetProfile: { type: 'string', format: 'profile', title: '目标预设' },
      scopes: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, title: '检查范围', default: ['test'] },
      paths: { type: 'array', items: { type: 'string' }, title: '目标路径', default: ['packages/plugins'] },
      retries: { type: 'integer', minimum: 1, maximum: 5, title: '重试次数', default: 2 },
    },
  }
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    models: {
      models: [
        { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off', 'high'] },
      ],
    },
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: false },
    ],
    profiles: [
      { id: 'ops', name: 'Ops Engineer' },
    ],
    locale: 'zh-CN',
    onAction: (_pluginId, actionId) => {
      if (actionId === 'list') {
        return {
          workflows: [
            { name: 'rich-wf', description: '富控件测试', updatedAt: 100, size: 512, inputSchema: richSchema },
          ],
        }
      }
      if (actionId === 'get') {
        return {
          workflow: {
            name: 'rich-wf',
            description: '富控件测试',
            updatedAt: 100,
            size: 512,
            inputSchema: richSchema,
            script: 'export const meta = { name: "rich-wf", description: "富控件测试" }\nreturn args',
          },
        }
      }
      if (actionId === 'run') {
        return {
          run: { id: 'wf_rich_1', name: 'rich-wf', savedName: 'rich-wf', status: 'running', createdAt: 1, updatedAt: 1 },
        }
      }
      return undefined
    },
  })

  const props = makeScreenProps({ wf: 'rich-wf' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    const drawer = ui.container.querySelector('.wf-lib-drawer') as HTMLElement | null
    assert.ok(drawer !== null)

    // 1. 验证各类共享控件全部正确挂载
    const modelBtn = drawer.querySelector('button.helmx-model-picker-trigger[aria-label="执行模型"]') as HTMLButtonElement | null
    assert.ok(modelBtn !== null, 'format="model" 应渲染共享 ModelPickerControl')

    const scopesTrigger = drawer.querySelector('button[aria-label="检查范围"]') as HTMLButtonElement | null
    assert.ok(scopesTrigger !== null, 'array(string+enum) 应渲染 MultiSelect 触发器')

    const pathsArea = drawer.querySelector('textarea') as HTMLTextAreaElement | null
    assert.ok(pathsArea !== null && pathsArea.value === 'packages/plugins', 'array(string) 应渲染 Textarea')

    const retriesInput = drawer.querySelector('input[type="number"]') as HTMLInputElement | null
    assert.ok(retriesInput !== null && retriesInput.value === '2', 'integer 应渲染 input[type="number"]')

    const nodeTrigger = drawer.querySelector('button[aria-label="目标节点"]') as HTMLButtonElement | null
    const profileTrigger = drawer.querySelector('button[aria-label="目标预设"]') as HTMLButtonElement | null
    assert.ok(nodeTrigger !== null && profileTrigger !== null)

    // 带非空 default 的目标节点下拉不应出现虚假的「（不指定）」选项
    await act(async () => { nodeTrigger.click() })
    const nodeOptionTexts = [...drawer.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
    assert.ok(!nodeOptionTexts.some((t) => t.includes('不指定')), '带非空 default 的 Select 不应渲染虚假未设置选项')
    assert.ok(nodeOptionTexts.some((t) => t.includes('gpu-1') && t.includes('离线')), '节点下拉应如实标注离线节点')
    const gpuOpt = [...drawer.querySelectorAll('[role="option"]')].find((el) => (el.textContent ?? '').includes('gpu-1')) as HTMLElement
    await act(async () => { gpuOpt.click() })

    // 选择模型
    await act(async () => { modelBtn.click() })
    const popover = document.body.querySelector('.composer-model-popover')
    assert.ok(popover !== null)
    const gptOpt = [...popover.querySelectorAll('button.composer-model-row-main')].find((el) => (el.textContent ?? '').includes('gpt-5')) as HTMLElement
    await act(async () => { gptOpt.click() })

    // 2. 切 JSON 写入未知字段 -> 切回 Form 时拦截并停留在 JSON 模式不丢数据
    await act(async () => { buttonByText(drawer, 'JSON').click() })
    const jsonInput = drawer.querySelector('.wf-lib-args-input') as HTMLInputElement | null
    assert.ok(jsonInput !== null)
    await act(async () => { setControlledValue(jsonInput, '{"targetNode":"gpu-1","undeclared":42}') })
    await act(async () => { buttonByText(drawer, '表单').click() })
    assert.ok(drawer.querySelector('.wf-lib-args-input') !== null, '含未知字段切 Form 必须停留在 JSON 模式不静默丢字段')
    assert.match(drawer.textContent ?? '', /undeclared/)

    // 移除未知字段并补上 unlisted 引用后再切回 Form -> 成功还原并保留状态，提交验证 args
    await act(async () => { setControlledValue(jsonInput, '{"model":"openai/gpt-5","targetNode":"gpu-1","targetProfile":"ops","scopes":["test","build"],"paths":["packages/plugins","packages/web"],"retries":3}') })
    await act(async () => { buttonByText(drawer, '表单').click() })
    assert.ok(drawer.querySelector('.wf-lib-args-input') === null, '合法 JSON 应成功切回表单模式')

    await act(async () => { submitRunButton(drawer).click() })
    await act(async () => {})
    const runCall = h.log.actions.find((a) => a.pluginId === 'builtin:workflow' && a.actionId === 'run')
    assert.deepEqual(runCall?.input, {
      name: 'rich-wf',
      args: {
        model: 'openai/gpt-5',
        targetNode: 'gpu-1',
        targetProfile: 'ops',
        scopes: ['test', 'build'],
        paths: ['packages/plugins', 'packages/web'],
        retries: 3,
      },
    })
  } finally {
    ui.unmount()
  }
})

test('工作流库 DirectoryInput：独立 targetCwd 与 schema format="directory" 共用跨节点目录选择器并保留已填路径', async () => {
  const dirSchema = {
    type: 'object',
    properties: {
      repoDir: { type: 'string', format: 'directory', title: '仓库目录' },
    },
  }
  const dirCalls: Array<{ nodeId: string; path?: string }> = []
  const waitForPickerPath = async (scope: ParentNode, expectedPath: string): Promise<void> => {
    for (let i = 0; i < 40; i += 1) {
      if ((scope.querySelector('.dir-picker-footer-path')?.textContent ?? '') === expectedPath) return
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
    }
    assert.fail(`expected picker path "${expectedPath}", got "${scope.querySelector('.dir-picker-footer-path')?.textContent ?? ''}"`)
  }

  const h = createWorkflowHostHarness({
    conversationId: 7,
    conversations: [makeConvSummary(7, { title: '构建盒会话', nodeId: 'build-box' })],
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: true },
      { id: 'build-box', kind: 'byom', online: true },
    ],
    locale: 'zh-CN',
    listNodeDirs: async (nodeId, opts) => {
      dirCalls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
      const byNode: Record<string, string> = {
        local: '/workspace/local-app',
        'gpu-1': '/srv/gpu-repo',
        'build-box': '/home/builder/project',
      }
      const homeDir = byNode[nodeId] ?? '/tmp'
      const reqPath = opts?.path
      if (reqPath !== undefined && reqPath !== homeDir && !reqPath.startsWith(`${homeDir}/`)) {
        throw Object.assign(new Error(`missing on ${nodeId}: ${reqPath}`), { code: 'not_found' })
      }
      const dirPath = reqPath ?? homeDir
      return {
        nodeId,
        platform: 'posix' as const,
        path: dirPath,
        parent: '/',
        home: dirPath,
        entries: [{ name: 'sub', path: `${dirPath}/sub` }],
        truncated: false,
      }
    },
    onAction: (_pluginId, actionId) => {
      if (actionId === 'list') {
        return {
          workflows: [{ name: 'dir-wf', description: '目录测试', updatedAt: 100, size: 512, inputSchema: dirSchema }],
        }
      }
      if (actionId === 'get') {
        return {
          workflow: {
            name: 'dir-wf',
            description: '目录测试',
            updatedAt: 100,
            size: 512,
            inputSchema: dirSchema,
            script: 'export const meta = { name: "dir-wf", description: "目录测试" }\nreturn args',
          },
        }
      }
      if (actionId === 'run') {
        return {
          run: { id: 'wf_dir_1', name: 'dir-wf', savedName: 'dir-wf', status: 'running', createdAt: 1, updatedAt: 1 },
        }
      }
      return undefined
    },
  })

  const props = makeScreenProps({ wf: 'dir-wf' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    const drawer = ui.container.querySelector('.wf-lib-drawer') as HTMLElement | null
    assert.ok(drawer !== null)

    const browseTriggers = [...drawer.querySelectorAll('button.cwd-picker-trigger')] as HTMLButtonElement[]
    assert.equal(browseTriggers.length, 2, '独立目标工作目录与 schema repoDir 均应渲染 DirectoryInput 浏览按钮')

    // 1. 独立 targetCwd 默认浏览 local 节点
    await act(async () => { browseTriggers[0]!.click() })
    await waitForPickerPath(drawer, '/workspace/local-app')
    assert.equal(dirCalls.at(-1)?.nodeId, 'local')
    await act(async () => {
      (drawer.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement).click()
    })
    assert.equal((drawer.querySelectorAll('input.cwd-picker-input')[0] as HTMLInputElement).value, '/workspace/local-app')

    // 2. 切换目标节点到 gpu-1：不应清空已填 targetCwd，再次浏览命中 gpu-1
    const targetNodeSelect = drawer.querySelector('.wf-target-grid button[role="combobox"]') as HTMLButtonElement
    await act(async () => { targetNodeSelect.click() })
    const gpuOpt = [...drawer.querySelectorAll('[role="option"]')].find((el) => (el.textContent ?? '').includes('gpu-1')) as HTMLElement
    await act(async () => { gpuOpt.click() })
    assert.equal((drawer.querySelectorAll('input.cwd-picker-input')[0] as HTMLInputElement).value, '/workspace/local-app', '切换节点时应保留已填路径')

    await act(async () => { browseTriggers[0]!.click() })
    await waitForPickerPath(drawer, '/srv/gpu-repo')
    assert.equal(dirCalls.at(-1)?.nodeId, 'gpu-1')
    await act(async () => {
      (drawer.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement).click()
    })

    // Standalone 模式下 schema repoDir 同样跟随 targetNodeId ('gpu-1') 浏览
    const schemaBrowse = [...drawer.querySelectorAll('.wf-args-form-fields button.cwd-picker-trigger')][0] as HTMLButtonElement
    await act(async () => { schemaBrowse.click() })
    await waitForPickerPath(drawer, '/srv/gpu-repo')
    assert.equal(dirCalls.at(-1)?.nodeId, 'gpu-1')
    await act(async () => {
      (drawer.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement).click()
    })

    // 提交 Standalone 运行校验 nodeId + cwd + args.repoDir
    await act(async () => { submitRunButton(drawer).click() })
    await act(async () => {})
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, {
      name: 'dir-wf',
      nodeId: 'gpu-1',
      cwd: '/srv/gpu-repo',
      args: { repoDir: '/srv/gpu-repo' },
    })

    // 3. 切回详情页 -> 切换对话绑定模式 -> schema repoDir 跟随选中会话节点 build-box 浏览
    await act(async () => { exactButton(ui.container, '关闭').click() })
    await act(async () => {})
    const reProps = makeScreenProps({ wf: 'dir-wf' })
    ui.rerender(e(WorkflowLibraryScreen, { ...reProps, inlineDrawer: true }))
    await act(async () => {})
    await act(async () => {})
    const drawer2 = ui.container.querySelector('.wf-lib-drawer') as HTMLElement
    await act(async () => { exactButton(drawer2, '绑定会话').click() })
    const convSelect = drawer2.querySelector('button[aria-label="目标会话"]') as HTMLButtonElement
    await act(async () => { convSelect.click() })
    const convOpt = [...drawer2.querySelectorAll('[role="option"]')].find((el) => (el.textContent ?? '').includes('构建盒会话')) as HTMLElement
    await act(async () => { convOpt.click() })

    const schemaBrowse2 = drawer2.querySelector('.wf-args-form-fields button.cwd-picker-trigger') as HTMLButtonElement
    await act(async () => { schemaBrowse2.click() })
    await waitForPickerPath(drawer2, '/home/builder/project')
    assert.equal(dirCalls.at(-1)?.nodeId, 'build-box')
    await act(async () => {
      (drawer2.querySelector('.dir-picker-footer-actions button.btn-primary') as HTMLButtonElement).click()
    })

    await act(async () => { submitRunButton(drawer2).click() })
    await act(async () => {})
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, {
      name: 'dir-wf',
      conversationId: 7,
      args: { repoDir: '/home/builder/project' },
    })
  } finally {
    ui.unmount()
  }
})

test('工作流库 Schema format="file"：按目标节点透传 includeFiles=true 选择文件并写入 args', async () => {
  const fileSchema = {
    type: 'object',
    required: ['configFile'],
    properties: {
      configFile: { type: 'string', format: 'file', title: '配置文件', description: '/srv/gpu-repo/config.yaml' },
    },
  }
  const dirCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'zh-CN',
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: true },
    ],
    listNodeDirs: async (nodeId, opts) => {
      dirCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      return {
        nodeId,
        platform: 'posix',
        home: '/srv/gpu-repo',
        path: opts?.path ?? '/srv/gpu-repo',
        parent: '/srv',
        entries: opts?.includeFiles
          ? [
              { name: 'scripts', path: '/srv/gpu-repo/scripts', kind: 'directory' },
              { name: 'config.yaml', path: '/srv/gpu-repo/config.yaml', kind: 'file' },
            ]
          : [{ name: 'scripts', path: '/srv/gpu-repo/scripts', kind: 'directory' }],
        truncated: false,
      }
    },
    onAction: (_pluginId, actionId) => {
      if (actionId === 'list') {
        return {
          workflows: [{ name: 'file-wf', description: '文件参数测试', updatedAt: 200, size: 512, inputSchema: fileSchema }],
        }
      }
      if (actionId === 'get') {
        return {
          workflow: {
            name: 'file-wf',
            description: '文件参数测试',
            updatedAt: 200,
            size: 512,
            inputSchema: fileSchema,
            script: 'export const meta = { name: "file-wf", description: "文件参数测试" }\nreturn args',
          },
        }
      }
      if (actionId === 'run') {
        return {
          run: { id: 'wf_file_1', name: 'file-wf', savedName: 'file-wf', status: 'running', createdAt: 1, updatedAt: 1 },
        }
      }
      return undefined
    },
  })

  const props = makeScreenProps({ wf: 'file-wf' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    const drawer = ui.container.querySelector('.wf-lib-drawer') as HTMLElement | null
    assert.ok(drawer !== null)

    const targetNodeSelect = drawer.querySelector('.wf-target-grid button[role="combobox"]') as HTMLButtonElement | null
    assert.ok(targetNodeSelect !== null)
    await act(async () => {
      targetNodeSelect.click()
    })
    const gpuOpt = [...drawer.querySelectorAll('[role="option"]')].find((el) =>
      (el.textContent ?? '').includes('gpu-1'),
    ) as HTMLElement | undefined
    assert.ok(gpuOpt !== undefined)
    await act(async () => {
      gpuOpt.click()
    })

    const fileInput = drawer.querySelector('.wf-args-form-fields input.cwd-picker-input') as HTMLInputElement | null
    const schemaFileBrowse = drawer.querySelector('.wf-args-form-fields button.cwd-picker-trigger') as HTMLButtonElement | null
    assert.ok(fileInput !== null && schemaFileBrowse !== null)
    assert.ok(drawer.textContent?.includes('/srv/gpu-repo/config.yaml'))

    await act(async () => {
      schemaFileBrowse.click()
    })
    for (let i = 0; i < 50; i += 1) {
      if (drawer.querySelector('.dir-picker-body')?.textContent?.includes('config.yaml') === true) break
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10))
      })
    }
    assert.deepEqual(dirCalls.at(-1), { nodeId: 'gpu-1', path: undefined, includeFiles: true })

    const fileRow = [...drawer.querySelectorAll('.helmx-list-row')].find((r) =>
      r.textContent?.includes('config.yaml'),
    )
    assert.ok(fileRow !== undefined)
    const useBtn = fileRow.querySelector('.helmx-list-row-actions button') as HTMLButtonElement | null
    assert.ok(useBtn !== null)
    await act(async () => {
      useBtn.click()
    })
    assert.equal(fileInput.value, '/srv/gpu-repo/config.yaml')

    await act(async () => {
      submitRunButton(drawer).click()
    })
    await act(async () => {})
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'run').at(-1)?.input, {
      name: 'file-wf',
      nodeId: 'gpu-1',
      args: { configFile: '/srv/gpu-repo/config.yaml' },
    })
  } finally {
    ui.unmount()
  }
})

function triggerFileInputChange(input: HTMLInputElement, file: { name: string; size: number; text: () => Promise<string> }): Promise<void> {
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(key !== undefined, '应存在 React props 挂钩')
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  const onChange = props['onChange'] as (ev: { currentTarget: { files: unknown[]; value: string }; target: { files: unknown[]; value: string } }) => void
  const fakeTarget = { files: [file], value: file.name }
  onChange({ currentTarget: fakeTarget, target: fakeTarget })
  return new Promise((resolve) => setTimeout(resolve, 20))
}

test('工作流库导入本地脚本：成功入库刷新并打开抽屉；冲突/非法脚本诚实展示错误且绝不静默 overwrite；空文件本地拦截', async () => {
  const importedScript = 'export const meta = { name: "local-import", description: "本地导入" }\nreturn "ok"'
  let workflowsList = [...LIST_RAW.workflows]
  let saveCalls = 0

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return { workflows: workflowsList }
      if (actionId === 'get') {
        const name = (input as { name?: string }).name
        if (name === 'local-import') {
          return {
            workflow: {
              name: 'local-import',
              description: '本地导入',
              updatedAt: 1_700_000_999_000,
              size: importedScript.length,
              script: importedScript,
            },
          }
        }
        return GET_RESULT
      }
      if (actionId === 'save') {
        saveCalls += 1
        const payload = input as { script?: string; overwrite?: boolean }
        assert.equal(payload.overwrite, undefined, '导入绝不得静默设置 overwrite: true')
        if (saveCalls === 1) {
          throw new Error('workflow "release" already exists; pass overwrite: true to replace')
        }
        workflowsList = [
          ...workflowsList,
          {
            name: 'local-import',
            description: '本地导入',
            updatedAt: 1_700_000_999_000,
            size: importedScript.length,
          },
        ]
        return {
          created: true,
          workflow: {
            name: 'local-import',
            description: '本地导入',
            updatedAt: 1_700_000_999_000,
            size: importedScript.length,
          },
        }
      }
      return undefined
    },
  })

  const props = makeScreenProps()
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})

    // 1. 顶栏应渲染「Import script」按钮与受限 accept 的隐藏文件输入（无 emoji）
    const importBtn = buttonByText(ui.container, 'Import script')
    assert.ok(importBtn !== undefined)
    const fileInput = ui.container.querySelector('input[type="file"].sr-only') as HTMLInputElement | null
    assert.ok(fileInput !== null, '应存在 .sr-only 文件选择 input')
    assert.match(fileInput.accept, /\.js/)
    assert.match(fileInput.accept, /\.mjs/)

    let clickedInput = false
    fileInput.click = () => {
      clickedInput = true
    }
    await act(async () => {
      importBtn.click()
    })
    assert.equal(clickedInput, true, '点击导入按钮应触发隐藏文件选择器')

    // 2. 空文件本地拦截，不发 save 动作
    await act(async () => {
      await triggerFileInputChange(fileInput, {
        name: 'empty.js',
        size: 3,
        text: async () => '   ',
      })
    })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'save').length, 0)
    assert.match(ui.container.textContent ?? '', /Selected file "empty\.js" is empty/)
    assert.ok(h.log.notices.some((n) => n.tone === 'error' && n.message.includes('is empty')))

    // 3. 冲突报错诚实展示 Callout 且保留错误消息，点击 Close 可关闭
    await act(async () => {
      await triggerFileInputChange(fileInput, {
        name: 'release.js',
        size: 64,
        text: async () => 'export const meta = { name: "release", description: "dup" }\nreturn 1',
      })
    })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'save').length, 1)
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'save')[0]?.input, {
      script: 'export const meta = { name: "release", description: "dup" }\nreturn 1',
    })
    assert.match(ui.container.textContent ?? '', /already exists/)
    const closeErrBtn = exactButton(ui.container, 'Close')
    await act(async () => {
      closeErrBtn.click()
    })
    assert.equal((ui.container.textContent ?? '').includes('already exists'), false)

    // 4. 成功导入 .mjs 文件 -> 调 save({ script })、刷新列表、发成功通知并切入新条目抽屉
    await act(async () => {
      await triggerFileInputChange(fileInput, {
        name: 'local-import.mjs',
        size: importedScript.length,
        text: async () => importedScript,
      })
    })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'save').length, 2)
    assert.deepEqual(h.log.actions.filter((a) => a.actionId === 'save')[1]?.input, {
      script: importedScript,
    })
    assert.ok(h.log.notices.some((n) => n.message.includes('Imported workflow local-import')))
    assert.equal(props.params['wf'], 'local-import', '导入成功后应打开新工作流详情抽屉')
    assert.equal(props.params['tab'], undefined)
    assert.ok(h.log.actions.filter((a) => a.actionId === 'list').length >= 2, '导入成功后应重新拉取列表')
  } finally {
    ui.unmount()
  }
})

test('WorkflowRunDetail 在 RunDrawer 中展示 skillSource 元信息与 Runs 列表描述', async () => {
  const skillRun: WorkflowRunSummary = {
    id: 'wf_skill_ui',
    name: 'PR Review',
    skillSource: { skillId: 'code-review', path: 'workflows/review.js' },
    status: 'completed',
    createdAt: 1000,
    updatedAt: 1500,
    hasResult: true,
    result: 'LGTM',
  }
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId) => {
      if (actionId === 'list') return { workflows: [] }
      if (actionId === 'runs') return { runs: [skillRun] }
      if (actionId === 'inspect') return { run: skillRun }
      return undefined
    },
  })
  const props = makeScreenProps({ tab: 'runs', run: 'wf_skill_ui' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    const rowText = ui.container.querySelector('.helmx-list-row[data-run-id="wf_skill_ui"]')?.textContent ?? ''
    assert.match(rowText, /code-review\/workflows\/review\.js/)
    const runDrawer = ui.container.querySelector('.wf-run-drawer')
    assert.ok(runDrawer !== null)
    assert.match(runDrawer.textContent ?? '', /Skill script/)
    assert.match(runDrawer.textContent ?? '', /code-review\/workflows\/review\.js/)
  } finally {
    ui.unmount()
  }
})

test('预设纯逻辑：parseWorkflowPresetList / filterWorkflowPresets / canQuickRunWorkflow', () => {
  const parsed = p.parseWorkflowPresetList({
    presets: [
      {
        id: 'preset_a1',
        name: 'Deploy Staging',
        workflowName: 'release',
        nodeId: 'gpu-1',
        cwd: '/srv/staging',
        args: { env: 'staging' },
        confirmBeforeRun: false,
        createdAt: 1000,
        updatedAt: 2000,
        health: { status: 'ok' },
        lastRun: { id: 'wf_1', status: 'completed', createdAt: 1500, updatedAt: 1900 },
      },
      {
        id: 'preset_b2',
        name: 'Prod Cleanup',
        workflowName: 'audit',
        createdAt: 1000,
        updatedAt: 1800,
        confirmBeforeRun: true,
        health: { status: 'missing_workflow', message: 'Missing audit' },
      },
    ],
  })
  assert.ok(parsed !== undefined)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0]!.lastRun?.id, 'wf_1')
  assert.equal(parsed[1]!.health.status, 'missing_workflow')
  assert.equal(p.parseWorkflowPresetList({ presets: [{ id: '', name: 'bad' }] }), undefined)

  assert.deepEqual(
    p.filterWorkflowPresets(parsed, 'gpu-1').map((x) => x.id),
    ['preset_a1'],
  )
  assert.deepEqual(
    p.filterWorkflowPresets(parsed, 'cleanup').map((x) => x.id),
    ['preset_b2'],
  )

  const items = p.parseSavedWorkflowList(LIST_RAW)!
  assert.equal(p.canQuickRunWorkflow(items[0]!), false, 'release 有必填且无默认值的 env 字段')
  assert.equal(p.canQuickRunWorkflow(items[1]!), true, 'audit 无参数，支持行内快捷运行')
  assert.equal(p.canQuickRunWorkflow(items[2]!), false, 'metadataError 定义不可行内快捷运行')
})

test('快捷预设卡片分区、一键运行（含 confirmBeforeRun 二次确认）与无必填参定义行尾直跑', async () => {
  const startedPresetRun: WorkflowRunSummary = {
    id: 'wf_preset_run_1',
    name: 'Deploy Staging',
    savedName: 'release',
    presetId: 'preset_stage',
    presetName: 'Deploy Staging',
    nodeId: 'gpu-1',
    cwd: '/srv/staging',
    status: 'running',
    createdAt: 2000,
    updatedAt: 2000,
    args: { env: 'staging' },
  }
  const startedProdRun: WorkflowRunSummary = {
    id: 'wf_preset_run_2',
    name: 'Deploy Prod',
    savedName: 'release',
    presetId: 'preset_prod',
    presetName: 'Deploy Prod',
    status: 'running',
    createdAt: 2100,
    updatedAt: 2100,
  }
  const startedAuditRun: WorkflowRunSummary = {
    id: 'wf_audit_quick_1',
    name: 'audit',
    savedName: 'audit',
    status: 'running',
    createdAt: 2200,
    updatedAt: 2200,
  }

  const presetsPayload = {
    presets: [
      {
        id: 'preset_stage',
        name: 'Deploy Staging',
        description: 'Pull latest image and rebuild staging',
        workflowName: 'release',
        nodeId: 'gpu-1',
        cwd: '/srv/staging',
        args: { env: 'staging' },
        createdAt: 1000,
        updatedAt: 2000,
        health: { status: 'ok' },
        lastRun: { id: 'wf_old', status: 'completed', createdAt: 1500, updatedAt: 1800 },
      },
      {
        id: 'preset_prod',
        name: 'Deploy Prod',
        workflowName: 'release',
        nodeId: 'local',
        cwd: '/srv/docker/prod-app',
        confirmBeforeRun: true,
        args: { env: 'prod' },
        createdAt: 1000,
        updatedAt: 1900,
        health: { status: 'ok' },
      },
      {
        id: 'preset_broken',
        name: 'Broken Preset',
        workflowName: 'deleted_wf',
        createdAt: 1000,
        updatedAt: 1800,
        health: { status: 'missing_workflow', message: 'Workflow deleted_wf missing' },
      },
    ],
  }

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'preset_list') return presetsPayload
      if (actionId === 'run') {
        const rec = input as Record<string, unknown>
        if (rec['preset'] === 'preset_stage') return { run: startedPresetRun }
        if (rec['preset'] === 'preset_prod') return { run: startedProdRun }
        if (rec['name'] === 'audit') return { run: startedAuditRun }
      }
      if (actionId === 'inspect') {
        const runId = (input as Record<string, unknown>)['runId']
        if (runId === startedPresetRun.id) return { run: startedPresetRun }
        if (runId === startedProdRun.id) return { run: startedProdRun }
        if (runId === startedAuditRun.id) return { run: startedAuditRun }
      }
      return undefined
    },
  })

  const props = makeScreenProps()
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})

    const presetRows = [...ui.container.querySelectorAll('.helmx-list-row[data-preset-id]')] as HTMLElement[]
    assert.equal(presetRows.length, 3, '快捷预设应以细线列表（ListRow）渲染 3 条')
    assert.equal(ui.container.querySelectorAll('.helmx-select-card').length, 0, '快捷预设不得再使用高密度 SelectCard 卡片网格')
    const topbarButtons = [...ui.container.querySelectorAll('.screen-header .stack-row button')] as HTMLButtonElement[]
    assert.equal(topbarButtons.length, 2, '顶栏动作保持克制：仅导入脚本 + 新建预设 2 枚按钮')
    assert.deepEqual(
      topbarButtons.map((b) => b.textContent?.trim()),
      ['Import script', 'New preset'],
    )

    // Preset rows stay compact: StatusLight precedes the trailing Run action button (no leading icon/meta/timestamp/pin)
    const stageRow = ui.container.querySelector('[data-preset-id="preset_stage"]')!
    const prodRow = ui.container.querySelector('[data-preset-id="preset_prod"]')!
    assert.ok(stageRow.querySelector('.helmx-list-row-leading') === null, '预设行不重复渲染闪电图标')
    assert.ok(stageRow.querySelector('.helmx-list-row-meta') === null, '预设行不渲染多行折行 meta 槽位')
    assert.ok(stageRow.querySelector('.helmx-list-row-trailing') === null, '预设行不再展示上次运行耗时与时间戳')
    assert.ok(stageRow.querySelector('.wf-lib-row-facts') === null, '预设行不再展示上次运行耗时与时间戳')
    const stageStatus = stageRow.querySelector('.helmx-list-row-status')!
    const stageActions = stageRow.querySelector('.helmx-list-row-actions')!
    assert.ok(stageStatus !== null && stageActions !== null)
    assert.ok(
      Boolean(stageStatus.compareDocumentPosition(stageActions) & 4),
      '指示灯必须位于运行按钮左侧，使运行按钮与下方列表右侧对齐',
    )
    assert.equal(stageActions.querySelectorAll('button').length, 1, '预设行尾仅保留运行按钮，无置顶图钉按钮')
    assert.equal(
      stageRow.querySelector('.helmx-list-row-desc')?.textContent,
      'Pull latest image and rebuild staging',
      '有描述时直接展示单行描述',
    )
    assert.equal(
      prodRow.querySelector('.helmx-list-row-desc')?.textContent,
      'release · …/docker/prod-app',
      '无描述时回退精简目标（省略本机 local）',
    )

    // Unhealthy preset Run button is disabled
    const brokenCard = ui.container.querySelector('[data-preset-id="preset_broken"]')!
    const brokenRunBtn = brokenCard.querySelector('.wf-quick-run-btn') as HTMLButtonElement
    assert.equal(brokenRunBtn.disabled, true, '异常预设禁止点击运行')

    // Definition row quick-run button uses the same actions slot as presets, and omits file size / timestamp
    const releaseRow = ui.container.querySelector('.helmx-list-row[data-workflow-name="release"]')!
    const auditRow = ui.container.querySelector('.helmx-list-row[data-workflow-name="audit"]')!
    assert.ok(releaseRow.querySelector('.wf-lib-row-facts') === null, '工作流定义行不再展示更新时间与文件大小')
    assert.ok(releaseRow.querySelector('.helmx-list-row-trailing') === null)
    assert.ok(releaseRow.querySelector('.helmx-list-row-actions') === null)
    assert.ok(auditRow.querySelector('.helmx-list-row-meta') === null, '无徽章的定义行不渲染空 meta 槽位')
    const auditQuickRunBtn = auditRow.querySelector('.helmx-list-row-actions .wf-quick-run-btn') as HTMLButtonElement | null
    assert.ok(auditQuickRunBtn !== null, '无必填参数的 audit 应在 actions 使用与预设对齐的统一快捷运行按钮')

    // 1. Direct preset run (confirmBeforeRun=false) calls run({ preset }) WITHOUT auto-opening RunDrawer,
    //    and attaches a deep-link `view` + `tag` on the launch toast so the user can inspect on demand.
    const stageRunBtn = ui.container.querySelector('[data-preset-id="preset_stage"] .wf-quick-run-btn') as HTMLButtonElement
    await act(async () => {
      stageRunBtn.click()
    })
    assert.deepEqual(
      h.log.actions.find((a) => a.actionId === 'run')?.input,
      { preset: 'preset_stage' },
    )
    assert.equal(props.params['run'], undefined, '快捷预设一键运行不应自动强弹 WorkflowRunDrawer')
    assert.equal(
      h.log.notices[0]?.options?.view,
      `screen:builtin:workflow/library?run=${startedPresetRun.id}`,
      '启动通知应附带直达运行抽屉的 view 深链',
    )
    assert.equal(h.log.notices[0]?.options?.tag, `helmx-wf-run-${startedPresetRun.id}`)

    // 2. Confirm-protected preset opens ConfirmDialog first, then runs on confirm without opening RunDrawer
    const prodRunBtn = ui.container.querySelector('[data-preset-id="preset_prod"] .wf-quick-run-btn') as HTMLButtonElement
    await act(async () => {
      prodRunBtn.click()
    })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'run').length, 1, '开启二次确认时未确认前不得发 run')
    const confirmBtn = exactButton(ui.container, 'Run preset')
    await act(async () => {
      confirmBtn.click()
    })
    assert.deepEqual(
      h.log.actions.filter((a) => a.actionId === 'run')[1]?.input,
      { preset: 'preset_prod' },
    )
    assert.equal(props.params['run'], undefined, '二次确认快捷预设启动后同样不强弹抽屉')

    // 3. Row quick-run on audit calls run({ name: 'audit' }) without opening RunDrawer
    await act(async () => {
      auditQuickRunBtn.click()
    })
    assert.deepEqual(
      h.log.actions.filter((a) => a.actionId === 'run')[2]?.input,
      { name: 'audit' },
    )
    assert.equal(props.params['run'], undefined, '定义行尾一键运行不应自动强弹抽屉')
    assert.equal(
      h.log.notices.at(-1)?.options?.view,
      `screen:builtin:workflow/library?run=${startedAuditRun.id}`,
    )
  } finally {
    ui.unmount()
  }
})

test('WorkflowRunDrawer 展示运行参数、支持全新重跑（rerunFromRunId）与存为预设，并对已脱敏参数禁用直接重跑', async () => {
    const normalRun: WorkflowRunSummary = {
      id: 'wf_hist_1',
      name: 'Deploy Staging',
      runtime: 'node',
      savedName: 'release',
      presetId: 'preset_stage',
      presetName: 'Deploy Staging',
      nodeId: 'gpu-1',
      cwd: '/srv/staging',
      status: 'completed',
      createdAt: 1000,
      updatedAt: 1500,
      hasResult: true,
      result: { ok: true },
      liveOutput: 'Pulling image...\nHealthy after 2 checks',
      args: { env: 'staging', tag: 'v1.2.3' },
    }
  const freshRerunResult: WorkflowRunSummary = {
    ...normalRun,
    id: 'wf_fresh_2',
    status: 'running',
    createdAt: 2000,
    updatedAt: 2000,
  }
  const redactedRun: WorkflowRunSummary = {
    id: 'wf_secret_1',
    name: 'release',
    savedName: 'release',
    status: 'completed',
    createdAt: 1000,
    updatedAt: 1200,
    args: { env: 'prod', token: '[REDACTED]' },
    argsRedacted: true,
  }

  let currentInspect: WorkflowRunSummary = normalRun
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'preset_list') return { presets: [] }
      if (actionId === 'inspect') {
        const id = (input as Record<string, unknown>)['runId']
        if (id === redactedRun.id) return { run: redactedRun }
        if (id === freshRerunResult.id) return { run: freshRerunResult }
        return { run: currentInspect }
      }
      if (actionId === 'run') return { run: freshRerunResult }
      return undefined
    },
  })

  const props = makeScreenProps({ run: normalRun.id })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})

    const runDrawer = ui.container.querySelector('.wf-run-drawer')!
    const drawerText = runDrawer.textContent ?? ''
    assert.match(drawerText, /Node script/)
    assert.match(drawerText, /Output log/)
    assert.match(drawerText, /Pulling image\.\.\./)
    assert.match(drawerText, /Arguments/)
    assert.match(drawerText, /v1\.2\.3/)
    assert.match(drawerText, /Preset/)

    // Result is hoisted above Arguments in drawerMode
    const resultBox = runDrawer.querySelector('.wf-result-box')!
    const argsBox = runDrawer.querySelector('.wf-args-disclosure')!
    assert.ok(resultBox !== null && argsBox !== null)
    assert.ok(
      Boolean(resultBox.compareDocumentPosition(argsBox) & 4),
      '抽屉模式下已完成的 Result 应置顶展示于参数与步骤之前',
    )

    // Arguments starts collapsed with inline preview and expands on click
    const argsToggle = runDrawer.querySelector<HTMLButtonElement>('.wf-args-disclosure button[aria-expanded]')!
    assert.ok(argsToggle !== null)
    assert.equal(argsToggle.getAttribute('aria-expanded'), 'false', '抽屉参数默认单行折叠')
    assert.ok(runDrawer.querySelector('.wf-args-disclosure .wf-pre') === null)
    await act(async () => {
      argsToggle.click()
    })
    assert.equal(argsToggle.getAttribute('aria-expanded'), 'true')
    assert.match(runDrawer.querySelector('.wf-args-disclosure .wf-pre')?.textContent ?? '', /"tag": "v1\.2\.3"/)

    // Quiet footer: at most 3 buttons (More actions + Discuss result + Re-run), single primary
    const footerButtons = [...runDrawer.querySelectorAll<HTMLButtonElement>('.primary-drawer-footer button')]
    assert.equal(footerButtons.length, 3, '抽屉底部收敛至最多 3 个控件（··· / 带结果进对话 / 重跑）')
    assert.equal(
      runDrawer.querySelectorAll('.primary-drawer-footer .btn-primary').length,
      1,
      '抽屉底部最多 1 枚主按钮',
    )

    // Click Re-run -> calls run({ rerunFromRunId }) and switches to new runId
    const rerunBtn = exactButton(runDrawer, 'Re-run')
    assert.equal(rerunBtn.disabled, false)
    await act(async () => {
      rerunBtn.click()
    })
    assert.deepEqual(h.log.actions.find((a) => a.actionId === 'run')?.input, {
      rerunFromRunId: normalRun.id,
    })
    assert.equal(props.params['run'], freshRerunResult.id)

    // Save as preset from completed normalRun via More actions menu switches atomically to ?preset=__new__ (clearing run)
    currentInspect = normalRun
    props.setParams({ run: normalRun.id, preset: undefined })
    await act(async () => {
      ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    })
    await act(async () => {})
    const refreshedDrawer = ui.container.querySelector('.wf-run-drawer')!
    const moreBtn = refreshedDrawer.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    assert.ok(moreBtn !== null, '次要操作应收入底部 ··· 菜单')
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await act(async () => {})
    const menuItems = [...ui.container.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const savePresetItem = menuItems.find((el) => el.textContent?.includes('Save as preset'))
    assert.ok(savePresetItem !== undefined, '··· 菜单应包含 Save as preset')
    assert.ok(menuItems.some((el) => el.textContent?.includes('Checkpoint replay')), '··· 菜单应包含 Checkpoint replay…')
    await act(async () => {
      savePresetItem.click()
    })
    assert.equal(props.params['preset'], '__new__')
    assert.equal(props.params['run'], undefined, '互斥抽屉：切到新建预设时应原子清空 run 参数')

    // Checkpoint replay from ··· menu opens ModalDialog and submits resumeFromRunId with optional args
    props.setParams({ run: normalRun.id, preset: undefined })
    await act(async () => {
      ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    })
    await act(async () => {})
    const replayDrawer = ui.container.querySelector('.wf-run-drawer')!
    const replayMoreBtn = replayDrawer.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    await act(async () => {
      replayMoreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await act(async () => {})
    const replayMenuItem = [...ui.container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('Checkpoint replay'),
    )
    assert.ok(replayMenuItem !== undefined)
    await act(async () => {
      replayMenuItem.click()
    })
    await act(async () => {})
    const replayModalSubmit = exactButton(ui.container, 'Start replay')
    await act(async () => {
      replayModalSubmit.click()
    })
    const replayCall = h.log.actions.filter((a) => a.actionId === 'run').at(-1)
    assert.deepEqual(replayCall?.input, { resumeFromRunId: normalRun.id })

    // Redacted run disables Re-run button and displays Redacted badge
    props.setParams({ run: redactedRun.id, preset: undefined })
    await act(async () => {
      ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    })
    await act(async () => {})
    const redactedDrawer = ui.container.querySelector('.wf-run-drawer')!
    assert.match(redactedDrawer.textContent ?? '', /Redacted/)
    const disabledRerunBtn = exactButton(redactedDrawer, 'Re-run')
    assert.equal(disabledRerunBtn.disabled, true, '含已脱敏参数的历史运行必须禁用一键全新重跑')
  } finally {
    ui.unmount()
  }
})

test('工作流库高频脚本交互：?autorun=1 单次安全触发、改参重跑预填表单、预设一键置顶与同名覆盖导入确认', async () => {
  const presetsState: WorkflowPresetView[] = [
    {
      id: 'p_confirm',
      name: '高危发布预设',
      workflowName: 'release',
      nodeId: 'local',
      cwd: '/srv/app',
      args: { env: 'prod' },
      confirmBeforeRun: true,
      pinned: false,
      createdAt: 100,
      updatedAt: 100,
      health: { status: 'ok' },
    },
  ]
  const nodeRun: WorkflowRunSummary = {
    id: 'wf_node_edit_1',
    name: 'release',
    savedName: 'release',
    runtime: 'node',
    nodeId: 'gpu-1',
    cwd: '/srv/app',
    args: { env: 'staging' },
    status: 'completed',
    createdAt: 200,
    updatedAt: 250,
    settledAt: 250,
  }
  const saveCalls: Array<{ script?: string; overwrite?: boolean }> = []
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [makeConvSummary(1)],
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'gpu-1', kind: 'byom', online: true },
    ],
    locale: 'zh-CN',
    onAction: (_pluginId, actionId, input) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'get') return GET_RESULT
      if (actionId === 'preset_list') return { presets: presetsState }
      if (actionId === 'preset_save') {
        const rec = input as { id?: string; pinned?: boolean }
        const target = presetsState.find((item) => item.id === rec.id)
        if (target !== undefined) target.pinned = rec.pinned === true
        return { created: false, preset: target ?? presetsState[0] }
      }
      if (actionId === 'inspect') return { run: nodeRun }
      if (actionId === 'run') {
        return { run: { id: 'wf_autorun_started', name: 'release', savedName: 'release', status: 'running', createdAt: 300, updatedAt: 300 } }
      }
      if (actionId === 'save') {
        const rec = input as { script?: string; overwrite?: boolean }
        saveCalls.push(rec)
        if (rec.overwrite !== true) {
          const err = new Error('a workflow named release already exists') as Error & {
            code?: string
            status?: number
            details?: Record<string, unknown>
          }
          err.code = 'workflow_already_exists'
          err.status = 409
          err.details = { name: 'release' }
          throw err
        }
        return { created: false, workflow: LIST_RAW.workflows[0] }
      }
      return undefined
    },
  })

  // 1) ?preset=p_confirm&autorun=1 clears autorun param and opens ConfirmDialog (never bypassing confirmBeforeRun)
  const props = makeScreenProps({ preset: 'p_confirm', autorun: '1' })
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})
    assert.equal(props.params['autorun'], undefined, 'autorun=1 消费后必须立即清空防刷新重复执行')
    assert.equal(h.log.actions.filter((a) => a.actionId === 'run').length, 0, 'confirmBeforeRun 预设不得绕过确认弹窗')
    assert.match(ui.container.textContent ?? '', /确认运行预设/)
    const confirmRunBtn = exactButton(ui.container, '确认运行')
    await act(async () => { confirmRunBtn.click() })
    await act(async () => {})
    assert.deepEqual(h.log.actions.find((a) => a.actionId === 'run')?.input, { preset: 'p_confirm' })

    // 2) Pin toggle in WorkflowPresetDrawer updates preset via preset_save with pinned: true
    props.setParams({ run: undefined, preset: 'p_confirm' })
    await act(async () => { ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true })) })
    await act(async () => {})
    const presetDrawer = ui.container.querySelector('.wf-lib-drawer')!
    assert.ok(presetDrawer !== null, '点击预设后应打开预设编辑抽屉')
    const pinSwitch = presetDrawer.querySelector<HTMLElement>('[aria-label="置顶预设"]')!
    assert.ok(pinSwitch !== null, '预设抽屉应包含置顶开关')
    await act(async () => { pinSwitch.click() })
    await act(async () => { exactButton(presetDrawer, '保存').click() })
    await act(async () => {})
    const pinCall = h.log.actions.find((a) => a.actionId === 'preset_save')
    assert.equal((pinCall?.input as { pinned?: boolean } | undefined)?.pinned, true)
    assert.equal((pinCall?.input as { overwrite?: boolean } | undefined)?.overwrite, true)

    // 3) Edit args & rerun from RunDrawer opens WorkflowLibraryDrawer seeded with prior run's nodeId/cwd/args
    props.setParams({ run: nodeRun.id })
    await act(async () => { ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true })) })
    await act(async () => {})
    const runDrawer = ui.container.querySelector('.wf-run-drawer')!
    const moreBtn = runDrawer.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    await act(async () => {
      moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
    })
    await act(async () => {})
    const editRerunItem = [...ui.container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      el.textContent?.includes('改参重跑'),
    )
    assert.ok(editRerunItem !== undefined, '··· 菜单应包含 改参重跑')
    await act(async () => { editRerunItem.click() })
    await act(async () => { ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true })) })
    await act(async () => {})
    assert.equal(props.params['wf'], 'release')
    assert.equal(props.params['run'], undefined)
    const defDrawer = ui.container.querySelector('.wf-lib-drawer')!
    assert.ok(defDrawer !== null)
    const cwdInput = defDrawer.querySelector<HTMLInputElement>('input[placeholder*="例如"]')
    assert.equal(cwdInput?.value, '/srv/app', '改参重跑应带入原运行 cwd')

    // 4) Importing an existing workflow opens overwrite ConfirmDialog and retries with overwrite: true
    const fileInput = ui.container.querySelector<HTMLInputElement>('input[type="file"]')!
    const fakeFile = new File(['export const meta = { name: "release", description: "v2" }\nreturn { ok: true }'], 'release.js', {
      type: 'text/javascript',
    })
    Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true })
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {})
    assert.equal(saveCalls.length, 1)
    assert.equal(saveCalls[0]?.overwrite, undefined)
    assert.match(ui.container.textContent ?? '', /覆盖已有工作流/)
    const overwriteBtn = exactButton(ui.container, '确认覆盖')
    await act(async () => { overwriteBtn.click() })
    await act(async () => {})
    assert.equal(saveCalls.length, 2)
    assert.equal(saveCalls[1]?.overwrite, true)
  } finally {
    ui.unmount()
  }
})

test('预设行与运行记录行直接内联展示最近一次 resultPreview 或失败 error（免开抽屉扫一眼知结果）', async () => {
  const presetsPayload: { presets: WorkflowPresetView[] } = {
    presets: [
      {
        id: 'preset_ok',
        name: 'Sync Ledger',
        description: 'Daily sync',
        workflowName: 'audit',
        createdAt: 1000,
        updatedAt: 2000,
        health: { status: 'ok' },
        lastRun: {
          id: 'wf_ok_1',
          status: 'completed',
          createdAt: 1500,
          updatedAt: 2100,
          settledAt: 2100,
          resultPreview: 'Synced 12 rows cleanly\nExtra detail line',
        },
      },
      {
        id: 'preset_fail',
        name: 'Nightly Backup',
        description: 'Backup DB',
        workflowName: 'audit',
        createdAt: 1000,
        updatedAt: 2000,
        health: { status: 'ok' },
        lastRun: {
          id: 'wf_fail_1',
          status: 'failed',
          createdAt: 1600,
          updatedAt: 2200,
          settledAt: 2200,
          error: 'Disk full on /mnt/backup\nsecond line',
        },
      },
    ],
  }
  const runsList: WorkflowRunSummary[] = [
    {
      id: 'wf_run_ok',
      name: 'Sync Ledger',
      kind: 'workflow',
      status: 'completed',
      createdAt: 1500,
      updatedAt: 2100,
      settledAt: 2100,
      resultPreview: 'Synced 12 rows cleanly\nExtra detail line',
    },
    {
      id: 'wf_run_fail',
      name: 'Nightly Backup',
      kind: 'workflow',
      status: 'failed',
      createdAt: 1600,
      updatedAt: 2200,
      settledAt: 2200,
      error: 'Disk full on /mnt/backup',
    },
  ]

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [],
    locale: 'en',
    onAction: (_pluginId, actionId) => {
      if (actionId === 'list') return LIST_RAW
      if (actionId === 'preset_list') return presetsPayload
      if (actionId === 'runs') return { runs: runsList, hasMore: false }
      return undefined
    },
  })

  const props = makeScreenProps()
  const ui = h.mountNode(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
  try {
    await act(async () => {})
    await act(async () => {})

    const okPresetRow = ui.container.querySelector('[data-preset-id="preset_ok"]')!
    const failPresetRow = ui.container.querySelector('[data-preset-id="preset_fail"]')!
    assert.equal(
      okPresetRow.querySelector('.helmx-list-row-desc')?.textContent,
      'Synced 12 rows cleanly',
      '成功预设行应直接展示单行 resultPreview',
    )
    assert.equal(
      failPresetRow.querySelector('.helmx-list-row-desc')?.textContent,
      'Disk full on /mnt/backup',
      '失败预设行应直接展示单行 error',
    )

    // Switch to Runs tab and verify WorkflowRunListRow surfaces resultPreview & error inline
    props.setParams({ tab: 'runs' })
    await act(async () => {
      ui.rerender(e(WorkflowLibraryScreen, { ...props, inlineDrawer: true }))
    })
    await act(async () => {})
    await act(async () => {})

    const okRunRow = ui.container.querySelector('[data-run-id="wf_run_ok"]')!
    const failRunRow = ui.container.querySelector('[data-run-id="wf_run_fail"]')!
    assert.equal(
      okRunRow.querySelector('.helmx-list-row-desc')?.textContent,
      'Synced 12 rows cleanly',
      '运行记录行成功时应优先展示 resultPreview 而非原始 ID',
    )
    assert.equal(
      failRunRow.querySelector('.helmx-list-row-desc')?.textContent,
      'Disk full on /mnt/backup',
      '运行记录行失败时应优先展示 error 首行',
    )
  } finally {
    ui.unmount()
  }
})
