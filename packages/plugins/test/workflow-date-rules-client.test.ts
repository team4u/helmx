/** builtin:workflow 相对日期规则 client 测试（纯模型 + WorkflowLibraryScreen / WorkflowPresetDrawer DOM 全链路）。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { HelmxError, type ScreenProps } from '@helmx/protocol'
import type { WorkflowDateRule as DateRule, WorkflowPresetView, WorkflowRunSummary } from '../src/contracts.js'
import {
  React, act, actClick, actSetValue, createWorkflowHostHarness, findButtonByText as buttonByText,
  findExactButton as exactButton, flushAct, importWorkflowArgsFormModel, importWorkflowClientModule,
  importWorkflowParsers, mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const [p, formModel, dateRules] = await Promise.all([
  importWorkflowParsers(),
  importWorkflowArgsFormModel(),
  importWorkflowClientModule('date-rule-model.ts', undefined, { realHooks: true }) as Promise<typeof import('../src/workflow/client/date-rule-model.js')>,
])
const WorkflowLibraryScreen = (await importWorkflowClientModule('library.tsx', undefined, { realHooks: true }))['WorkflowLibraryScreen'] as (props: ScreenProps & { inlineDrawer?: boolean }) => React.ReactElement

type HostHarness = ReturnType<typeof createWorkflowHostHarness>
const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone
const dateField = (title: string, extra: Record<string, unknown> = {}) => ({ type: 'string', format: 'date', title, ...extra })
const REPORT_SCHEMA = {
  type: 'object', required: ['label', 'startDate', 'endDate'],
  properties: { label: { type: 'string', title: 'Label' }, startDate: dateField('Start'), endDate: dateField('End'), updatedAt: { type: 'string', format: 'date-time', title: 'Updated' } },
}
const COMPARE_SCHEMA = {
  type: 'object',
  properties: {
    period: { type: 'object', title: 'Period', properties: { start: dateField('Start'), end: dateField('End') } },
    compare: { type: 'object', title: 'Compare', properties: { start: dateField('Start'), end: dateField('End') } },
  },
}

const makeWfRun = (id: string, name: string, over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({ id, name, status: 'running', createdAt: 1000, updatedAt: 1000, ...over })
const makeWfPreset = (id: string, name: string, workflowName: string, over: Partial<WorkflowPresetView> = {}): WorkflowPresetView => ({ id, name, workflowName, createdAt: 1000, updatedAt: 2000, health: { status: 'ok' }, ...over })

function makeScreenProps(initial: Record<string, string> = {}) {
  const params: Record<string, string> = { ...initial }
  return { pluginId: 'builtin:workflow', screenId: 'library', isSplit: false, get params() { return { ...params } }, setParams: (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete params[k]; else params[k] = v } } }
}

const submitRunButton = (scope: ParentNode): HTMLButtonElement => {
  const btn = scope.querySelector<HTMLButtonElement>('.wf-lib-run-actions button[data-action="run"]')
  assert.ok(btn !== null)
  return btn
}
const rulesEditor = (scope: ParentNode) => scope.querySelector<HTMLElement>('.wf-date-rules')
const optionTexts = (scope: ParentNode) => [...scope.querySelectorAll<HTMLElement>('[role="option"]')].map((o) => o.textContent?.trim() ?? '')
/** 按 aria-label 或关联 `<label>` 文本定位 Select 触发器。 */
function combobox(scope: ParentNode, name: string): HTMLButtonElement {
  const byAria = scope.querySelector<HTMLButtonElement>(`button[role="combobox"][aria-label="${name}"]`)
  if (byAria !== null) return byAria
  const htmlFor = [...scope.querySelectorAll('label')].find((l) => l.textContent?.trim() === name)?.htmlFor
  const byLabel = htmlFor ? scope.querySelector<HTMLButtonElement>(`button[id="${htmlFor}"]`) : null
  assert.ok(byLabel !== null, `missing combobox ${name}`)
  return byLabel
}
const ownSelect = (trigger: HTMLElement): ParentNode => trigger.closest<HTMLElement>('.helmx-select') ?? trigger.parentElement!
async function openOptions(scope: ParentNode, name: string): Promise<string[]> {
  const trigger = combobox(scope, name)
  await actClick(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  return optionTexts(ownSelect(trigger))
}
async function chooseOpen(scope: ParentNode, name: string, optionText: string): Promise<void> {
  const trigger = combobox(scope, name)
  const opt = [...ownSelect(trigger).querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.textContent?.trim() === optionText)
  assert.ok(opt !== undefined, `missing option ${optionText} for ${name} (got: ${optionTexts(ownSelect(trigger)).slice(0, 6).join(' | ')})`)
  await actClick(opt)
}
async function pick(scope: ParentNode, name: string, optionText: string): Promise<void> {
  await openOptions(scope, name)
  await chooseOpen(scope, name, optionText)
}
const runInputs = (h: HostHarness) => h.log.actions.filter((a) => a.actionId === 'run').map((a) => a.input as Record<string, unknown>)
const saveInputs = (h: HostHarness) => h.log.actions.filter((a) => a.actionId === 'preset_save').map((a) => a.input as Record<string, unknown>)

function libraryActions(workflows: Array<{ name: string; inputSchema: Record<string, unknown> }>, presets: WorkflowPresetView[] = []) {
  return (_pluginId: string, actionId: string, input: unknown) => {
    if (actionId === 'list') return { workflows: workflows.map((wf) => ({ name: wf.name, description: `${wf.name} flow`, updatedAt: 100, size: 512, inputSchema: wf.inputSchema })) }
    if (actionId === 'get') {
      const wf = workflows.find((w) => w.name === (input as { name?: string }).name)
      return wf ? { workflow: { name: wf.name, description: `${wf.name} flow`, updatedAt: 100, size: 512, script: `export const meta = { name: "${wf.name}" }\nreturn args` } } : undefined
    }
    if (actionId === 'run') {
      const rec = input as { name?: string; args?: unknown }
      return { run: makeWfRun('wf_run_1', rec.name ?? 'wf', { savedName: rec.name, status: 'completed', args: rec.args }) }
    }
    if (actionId === 'preset_list') return { presets }
    if (actionId === 'preset_save') {
      const rec = input as { name: string; workflowName?: string } & WorkflowPresetView
      return { created: true, preset: makeWfPreset('preset_new', rec.name, rec.workflowName ?? 'report', { args: rec.args, dateRules: rec.dateRules }) }
    }
    return undefined
  }
}

async function mountLibrary(
  options: Omit<Parameters<typeof createWorkflowHostHarness>[0], 'conversationId'> & { conversationId?: number },
  params: Record<string, string>,
  fn: (ctx: { h: HostHarness; props: ReturnType<typeof makeScreenProps>; ui: { container: HTMLElement }; rerender: (nextParams?: Record<string, string>) => Promise<void> }) => Promise<void>,
): Promise<void> {
  const { conversationId = 1, ...rest } = options
  const h = createWorkflowHostHarness({ conversations: [], locale: 'en', ...rest, conversationId })
  const props = makeScreenProps(params)
  const renderEl = () => e(WorkflowLibraryScreen, { ...props, inlineDrawer: true })
  await h.withMounted(renderEl(), async (ui) => {
    await flushAct(2)
    // 宿主 setParams 在测试里只改参数不触发重渲染：导航后先按当前参数重渲染（让已关闭抽屉卸载），再按新参数渲染。
    await fn({ h, props, ui, rerender: async (nextParams) => {
      if (nextParams !== undefined) { await act(async () => { ui.rerender(renderEl()) }); await flushAct() }
      await act(async () => { ui.rerender(e(WorkflowLibraryScreen, { ...makeScreenProps(nextParams ?? props.params), inlineDrawer: true })) }); await flushAct(2)
    } })
  })
}

test('日期规则纯模型：边界解析、日期字段收集、草稿编译与互斥选项', () => {
  const valid: DateRule[] = [
    { preset: 'lastNDays', timezone: 'Asia/Shanghai', start: '/period/start', end: '/period/end', days: 14 },
    { preset: 'thisWeek', timezone: 'UTC', start: '/from', end: '/to' },
  ]
  assert.deepEqual(dateRules.parseWorkflowDateRules(valid), valid)
  assert.deepEqual(dateRules.parseWorkflowDateRules([]), [])
  for (const bad of [undefined, {}, 'x', [{ ...valid[1], preset: 'custom' }], [{ ...valid[1], start: '' }], [{ ...valid[1], days: 0 }], [{ ...valid[1], days: 1.5 }], [{ ...valid[1], timezone: 8 }], [valid[1], 42]]) {
    assert.equal(dateRules.parseWorkflowDateRules(bad), undefined)
  }

  const fields = formModel.extractSchemaFormFields({
    type: 'object',
    properties: {
      root: dateField('Root'), updatedAt: { type: 'string', format: 'date-time' }, month: { type: 'string', 'x-helmx': { widget: 'month' } },
      'a/b': dateField('Slash'), 'm~n': dateField('Tilde'),
      group: { type: 'object', title: 'Group', properties: { inner: dateField('Inner'), list: { type: 'array', items: dateField('Item') } } },
    },
  }).fields
  const dateFields = dateRules.collectWorkflowDateFields(fields)
  assert.deepEqual(dateFields, [
    { pointer: '/root', label: 'Root' }, { pointer: '/a~1b', label: 'Slash' }, { pointer: '/m~0n', label: 'Tilde' }, { pointer: '/group/inner', label: 'Group / Inner' },
  ])
  assert.equal(dateRules.dateRulePointer(['group', 'a/b']), '/group/a~1b')
  assert.equal(dateRules.defaultDateRuleTimezone(), BROWSER_ZONE)

  const first = dateRules.createDateRuleDraft(dateFields, new Set(['/root']))
  assert.deepEqual(first, { preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/a~1b', end: '/m~0n', days: '7' })
  assert.deepEqual(dateRules.createDateRuleDraft(dateFields, dateRules.dateRuleDraftPointers([first]), 'UTC'), { preset: 'lastNDays', timezone: 'UTC', start: '/root', end: '/group/inner', days: '7' })
  assert.deepEqual(dateRules.toDateRuleDrafts(valid), [
    { preset: 'lastNDays', timezone: 'Asia/Shanghai', start: '/period/start', end: '/period/end', days: '14' },
    { preset: 'thisWeek', timezone: 'UTC', start: '/from', end: '/to', days: '7' },
  ])

  assert.deepEqual(dateRules.buildWorkflowDateRules(dateRules.toDateRuleDrafts(valid), dateFields), { ok: false, reason: 'missing_endpoint', index: 0 })
  const bound = dateRules.toDateRuleDrafts([{ preset: 'thisMonth', timezone: 'Europe/Berlin', start: '/root', end: '/a~1b' }, { preset: 'lastNDays', timezone: 'UTC', start: '/m~0n', end: '/group/inner', days: 3 }])
  const built = dateRules.buildWorkflowDateRules(bound, dateFields)
  assert.ok(built.ok)
  if (built.ok) {
    assert.deepEqual(built.rules, [{ preset: 'thisMonth', timezone: 'Europe/Berlin', start: '/root', end: '/a~1b' }, { preset: 'lastNDays', timezone: 'UTC', start: '/m~0n', end: '/group/inner', days: 3 }])
  }
  for (const days of ['', '0', '-2', '2.5', 'abc']) {
    assert.deepEqual(dateRules.buildWorkflowDateRules([{ ...bound[1]!, days }], dateFields), { ok: false, reason: 'invalid_days', index: 0 })
  }

  assert.deepEqual(dateRules.dateRuleEndpointOptions(dateFields, bound, 0, 'start', '[missing]').map((o) => o.value), ['/root'])
  assert.deepEqual(dateRules.dateRuleEndpointOptions(dateFields, bound, 0, 'end', '[missing]').map((o) => o.value), ['/a~1b'])
  assert.deepEqual(dateRules.dateRuleEndpointOptions(dateFields, bound, 1, 'end', '[missing]'), [{ value: '/group/inner', label: 'Group / Inner' }])
  const drifted = dateRules.toDateRuleDrafts([{ preset: 'today', timezone: 'UTC', start: '/removed', end: '/root' }])
  assert.deepEqual(dateRules.dateRuleEndpointOptions(dateFields, drifted, 0, 'start', '[missing]'), [
    { value: '/a~1b', label: 'Slash' }, { value: '/m~0n', label: 'Tilde' }, { value: '/group/inner', label: 'Group / Inner' }, { value: '/removed', label: '/removed [missing]' },
  ])
  assert.deepEqual(dateRules.buildWorkflowDateRules(drifted, dateFields), { ok: false, reason: 'missing_endpoint', index: 0 })
  assert.deepEqual(dateRules.pruneDateRuleDrafts([...bound, ...drifted], dateFields), bound)


  const presetWithRules = p.parseWorkflowPresetView({ id: 'p1', name: 'Monthly', workflowName: 'report', createdAt: 1, updatedAt: 2, health: { status: 'ok' }, args: { label: 'x' }, dateRules: valid })
  assert.deepEqual(presetWithRules?.dateRules, valid)
  assert.deepEqual(
    [p.parseWorkflowPresetView({ id: 'p2', name: 'Bad', workflowName: 'report', createdAt: 1, updatedAt: 2, dateRules: [{ preset: 'today' }] }), p.parseWorkflowPresetList({ presets: [{ id: 'p3', name: 'None', workflowName: 'report', createdAt: 1, updatedAt: 2 }] })],
    [undefined, [{ id: 'p3', name: 'None', workflowName: 'report', createdAt: 1, updatedAt: 2, health: { status: 'ok' } }]],
  )
})

test('工作流启动抽屉：添加/改选/移除日期规则，必填日期由规则接管，运行携带 dateRules；JSON 模式原样透传', async () => {
  await mountLibrary({ onAction: libraryActions([{ name: 'report', inputSchema: REPORT_SCHEMA }, { name: 'plain', inputSchema: { type: 'object', properties: { only: dateField('Only') } } }]) }, { wf: 'report' }, async ({ h, props, ui, rerender }) => {
    // 运行成功后抽屉异步关闭（onSuccess 在微任务中推进），等待参数落定再重开。
    const settle = async () => { for (let i = 0; i < 20 && props.params['wf'] !== undefined; i += 1) await flushAct(); await flushAct() }
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const editor = rulesEditor(drawer)!
    assert.ok(editor.dataset['dateRuleCount'] === '0' && /Date range rules/.test(editor.textContent ?? ''))
    assert.equal(drawer.querySelectorAll('.wf-args-form-fields input[type="date"]').length, 2)

    await actClick(buttonByText(editor, 'Add rule'))
    assert.equal(editor.dataset['dateRuleCount'], '1')
    assert.equal(editor.textContent?.includes('Add rule'), false)
    assert.deepEqual([...drawer.querySelectorAll('.wf-args-form-fields label')].map((l) => l.textContent), ['Label', 'Updated'])
    assert.deepEqual([combobox(editor, 'Date range').textContent, drawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!.value, combobox(editor, 'Start date field').textContent, combobox(editor, 'End date field').textContent, combobox(editor, 'Time zone').textContent], ['Last N days', '7', 'Start', 'End', BROWSER_ZONE])

    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!, '0')
    await actClick(submitRunButton(drawer))
    assert.equal(runInputs(h).length, 0)
    assert.match(drawer.querySelector('.wf-args-section')!.textContent ?? '', /Date rule 1: days must be a positive integer/)
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!, '14')

    await pick(editor, 'Date range', 'Last week')
    assert.ok(drawer.querySelector('input[aria-label="Days"]') === null)
    await pick(editor, 'Date range', 'Last N days')
    assert.equal(drawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!.value, '14')
    await pick(editor, 'Time zone', 'Asia/Tokyo')
    assert.equal(combobox(editor, 'Time zone').textContent, 'Asia/Tokyo')
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Label"]')!, 'q3')
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(runInputs(h), [{ name: 'report', args: { label: 'q3' }, dateRules: [{ preset: 'lastNDays', timezone: 'Asia/Tokyo', start: '/startDate', end: '/endDate', days: 14 }] }])

    // 未加规则的既有行为保持：参数与载荷不变，不出现 dateRules 键。
    await settle()
    await rerender({ wf: 'report' })
    const fresh = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    assert.ok(rulesEditor(fresh)!.dataset['dateRuleCount'] === '0' && fresh.querySelectorAll('.wf-args-form-fields input[type="date"]').length === 2)
    await actSetValue(fresh.querySelector<HTMLInputElement>('input[aria-label="Label"]')!, 'fresh')
    await actSetValue(fresh.querySelector<HTMLInputElement>('input[aria-label="Start"]')!, '2026-01-01')
    await actSetValue(fresh.querySelector<HTMLInputElement>('input[aria-label="End"]')!, '2026-01-02')
    await actClick(submitRunButton(fresh))
    await flushAct()
    assert.deepEqual(runInputs(h).at(-1), { name: 'report', args: { label: 'fresh', startDate: '2026-01-01', endDate: '2026-01-02' } })

    await actClick(buttonByText(rulesEditor(fresh)!, 'Add rule'))
    await actClick(buttonByText(fresh, 'JSON'))
    assert.deepEqual(JSON.parse(fresh.querySelector<HTMLTextAreaElement>('textarea.wf-lib-args-input')!.value), { label: 'fresh' })
    await actClick(buttonByText(fresh, 'Form'))
    assert.equal(fresh.querySelector<HTMLInputElement>('input[aria-label="Label"]')!.value, 'fresh')
    await actClick(buttonByText(fresh, 'JSON'))
    await actSetValue(fresh.querySelector<HTMLTextAreaElement>('textarea.wf-lib-args-input')!, '{"label":"from JSON"}')
    await actClick(buttonByText(fresh, 'Form'))
    assert.equal(fresh.querySelector<HTMLInputElement>('input[aria-label="Label"]')!.value, 'from JSON')
    await actClick(buttonByText(fresh, 'JSON'))
    await actSetValue(fresh.querySelector<HTMLTextAreaElement>('textarea.wf-lib-args-input')!, '{"label":"q4","startDate":"2026-05-01"}')
    await actClick(submitRunButton(fresh))
    await flushAct()
    assert.deepEqual(runInputs(h).at(-1), {
      name: 'report', args: { label: 'q4', startDate: '2026-05-01' }, dateRules: [{ preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/startDate', end: '/endDate', days: 7 }],
    })

    // 只有一个日期字段时不展示规则编辑器。
    await rerender({ wf: 'plain' })
    const plainDrawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    assert.ok(rulesEditor(plainDrawer) === null && plainDrawer.querySelector('input[aria-label="Only"][type="date"]') !== null)
  })
})

test('嵌套日期字段：起止改选与多规则互斥占用；运行与存为预设均携带规则，预设抽屉回填规则并保存', async () => {
  const actions = libraryActions([{ name: 'compare', inputSchema: COMPARE_SCHEMA }, { name: 'report', inputSchema: REPORT_SCHEMA }])
  // 可选对象分组先点“Add”展开，嵌套日期输入才渲染并可被规则接管。
  const addOptionalGroups = async (drawer: HTMLElement) => {
    for (const btn of [...drawer.querySelectorAll<HTMLButtonElement>('.wf-args-form-fields button')].filter((b) => b.textContent?.trim() === 'Add')) await actClick(btn)
  }
  await mountLibrary({ onAction: actions }, { wf: 'compare' }, async ({ h, props, ui, rerender }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const editor = rulesEditor(drawer)!
    await addOptionalGroups(drawer)
    await actClick(buttonByText(editor, 'Add rule'))
    assert.equal(combobox(editor, 'Start date field').textContent, 'Period / Start')
    assert.deepEqual(await openOptions(editor, 'Start date field'), ['Period / Start', 'Compare / Start', 'Compare / End'])
    await chooseOpen(editor, 'Start date field', 'Compare / End')
    assert.equal(combobox(editor, 'End date field').textContent, 'Period / End')
    assert.deepEqual(await openOptions(editor, 'End date field'), ['Period / Start', 'Period / End', 'Compare / Start'])
    await chooseOpen(editor, 'End date field', 'Period / End')
    await pick(editor, 'Start date field', 'Period / Start')

    await actClick(buttonByText(editor, 'Add rule'))
    assert.equal(editor.dataset['dateRuleCount'], '2')
    const second = editor.querySelector<HTMLElement>('[data-date-rule-index="1"]')!
    assert.deepEqual([combobox(second, 'Start date field').textContent, combobox(second, 'End date field').textContent], ['Compare / Start', 'Compare / End'])
    assert.deepEqual(await openOptions(editor, 'Start date field'), ['Period / Start'])
    await chooseOpen(editor, 'Start date field', 'Period / Start')
    await pick(second, 'Date range', 'This month')
    await pick(second, 'Time zone', 'America/New_York')
    assert.equal(drawer.querySelectorAll('.wf-args-form-fields input[type="date"]').length, 0)

    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!, '30')
    await actClick(buttonByText(drawer, 'Save as preset'))
    await flushAct()
    assert.equal(props.params['preset'], '__new__')
    await rerender()
    const presetDrawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const presetEditor = rulesEditor(presetDrawer)!
    assert.equal(presetEditor.dataset['dateRuleCount'], '2')
    assert.equal(presetDrawer.querySelector<HTMLInputElement>('input[aria-label="Days"]')!.value, '30')
    assert.equal(combobox(presetEditor.querySelector('[data-date-rule-index="1"]')!, 'Time zone').textContent, 'America/New_York')
    await actClick(presetDrawer.querySelector<HTMLButtonElement>('button[aria-label="Remove date rule 2"]')!)
    assert.equal(presetEditor.dataset['dateRuleCount'], '1')
    await actSetValue(presetDrawer.querySelector<HTMLInputElement>('input[placeholder*="Deploy staging API"]')!, 'Rolling compare')
    await actClick(exactButton(presetDrawer, 'Save'))
    await flushAct()
    assert.deepEqual(saveInputs(h), [{
      name: 'Rolling compare', workflowName: 'compare', confirmBeforeRun: false, pinned: false, args: { period: {}, compare: {} },
      dateRules: [{ preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/period/start', end: '/period/end', days: 30 }],
    }])
  })

  await mountLibrary({ onAction: actions }, { wf: 'compare' }, async ({ h, ui }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const editor = rulesEditor(drawer)!
    await actClick(buttonByText(editor, 'Add rule'))
    await actClick(buttonByText(editor, 'Add rule'))
    await actClick(submitRunButton(drawer))
    await flushAct()
    assert.deepEqual(runInputs(h), [{
      name: 'compare',
      dateRules: [
        { preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/period/start', end: '/period/end', days: 7 },
        { preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/compare/start', end: '/compare/end', days: 7 },
      ],
    }])
  })
})

test('预设抽屉：回填已存规则并原样保存；切换工作流裁剪失效规则；失效字段阻断保存并要求重选', async () => {
  const presets = [
    makeWfPreset('p_monthly', 'Monthly', 'report', { args: { label: 'monthly' }, dateRules: [{ preset: 'thisMonth', timezone: 'Europe/Berlin', start: '/startDate', end: '/endDate' }] }),
    makeWfPreset('p_drift', 'Drifted', 'report', { dateRules: [{ preset: 'today', timezone: 'UTC', start: '/removed', end: '/endDate' }] }),
  ]
  await mountLibrary({ onAction: libraryActions([{ name: 'report', inputSchema: REPORT_SCHEMA }, { name: 'plain', inputSchema: { type: 'object', properties: { only: dateField('Only') } } }], presets) }, { preset: 'p_monthly' }, async ({ h, ui, rerender }) => {
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const editor = rulesEditor(drawer)!
    assert.equal(editor.dataset['dateRuleCount'], '1')
    assert.deepEqual([combobox(editor, 'Date range').textContent, combobox(editor, 'Time zone').textContent, combobox(editor, 'Start date field').textContent, combobox(editor, 'End date field').textContent], ['This month', 'Europe/Berlin', 'Start', 'End'])
    assert.equal(drawer.querySelector<HTMLInputElement>('input[aria-label="Label"]')!.value, 'monthly')
    await actClick(exactButton(drawer, 'Save'))
    await flushAct()
    assert.deepEqual(saveInputs(h), [{
      id: 'p_monthly', overwrite: true, name: 'Monthly', workflowName: 'report', confirmBeforeRun: false, pinned: false, args: { label: 'monthly' },
      dateRules: [{ preset: 'thisMonth', timezone: 'Europe/Berlin', start: '/startDate', end: '/endDate' }],
    }])

    await pick(drawer, 'Workflow', 'plain')
    assert.ok(rulesEditor(drawer) === null)
    await pick(drawer, 'Workflow', 'report')
    assert.ok(rulesEditor(drawer)!.dataset['dateRuleCount'] === '0' && rulesEditor(drawer)!.querySelector('.wf-date-rule') === null)
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Label"]')!, 'manual')
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="Start"]')!, '2026-01-01')
    await actSetValue(drawer.querySelector<HTMLInputElement>('input[aria-label="End"]')!, '2026-01-02')
    await actClick(exactButton(drawer, 'Save'))
    await flushAct()
    assert.deepEqual(saveInputs(h).at(-1), { id: 'p_monthly', overwrite: true, name: 'Monthly', workflowName: 'report', confirmBeforeRun: false, pinned: false, args: { label: 'manual', startDate: '2026-01-01', endDate: '2026-01-02' } })

    await rerender({ preset: 'p_drift' })
    const driftDrawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    assert.equal(combobox(driftDrawer, 'Start date field').textContent, '/removed [missing]')
    await actClick(exactButton(driftDrawer, 'Save'))
    assert.equal(saveInputs(h).length, 2)
    assert.match(driftDrawer.textContent ?? '', /Select the start and end date fields for date rule 1\./)
    await pick(driftDrawer, 'Start date field', 'Start')
    await actSetValue(driftDrawer.querySelector<HTMLInputElement>('input[aria-label="Label"]')!, 'drift')
    await actClick(exactButton(driftDrawer, 'Save'))
    await flushAct()
    assert.deepEqual(saveInputs(h).at(-1), {
      id: 'p_drift', overwrite: true, name: 'Drifted', workflowName: 'report', confirmBeforeRun: false, pinned: false, args: { label: 'drift' },
      dateRules: [{ preset: 'today', timezone: 'UTC', start: '/startDate', end: '/endDate' }],
    })
  })
})

test('启动与预设保存失败时将服务端错误定位到参数字段', async () => {
  const presets = [makeWfPreset('monthly', 'Monthly', 'report', { args: { label: 'invalid' }, dateRules: [{ preset: 'lastMonth', timezone: 'UTC', start: '/startDate', end: '/endDate' }] })]
  const actions = libraryActions([{ name: 'report', inputSchema: REPORT_SCHEMA }], presets)
  for (const target of ['run', 'preset_save'] as const) {
    await mountLibrary({ onAction: (plugin, action, input) => {
      if (action === target) throw new HelmxError('validation_error', 'Invalid report arguments', 400, {
        errors: [{ instancePath: '/label', message: 'Report label is unavailable' }],
      })
      return actions(plugin, action, input)
    } }, target === 'run' ? { wf: 'report' } : { preset: 'monthly' }, async ({ ui }) => {
      const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
      const label = drawer.querySelector<HTMLInputElement>('input[aria-label="Label"]')!
      if (target === 'run') {
        await actClick(buttonByText(rulesEditor(drawer)!, 'Add rule'))
        await actSetValue(label, 'invalid')
      }
      await actClick(target === 'run' ? submitRunButton(drawer) : exactButton(drawer, 'Save'))
      await flushAct()
      assert.equal(label.getAttribute('aria-invalid'), 'true')
      assert.ok(drawer.textContent?.includes('Report label is unavailable'))
      await actSetValue(label, 'valid')
      assert.ok(label.getAttribute('aria-invalid') !== 'true')
      assert.ok(!drawer.textContent?.includes('Report label is unavailable'))
    })
  }
})

test('改参重跑不带入日期规则：物化日期原样回填，原样运行不附加 dateRules；可手动重新选择规则', async () => {
  const seeded = makeWfRun('wf_hist', 'report', { savedName: 'report', status: 'completed', createdAt: 1, updatedAt: 2, args: { label: 'frozen', startDate: '2026-02-01', endDate: '2026-02-07' } })
  const actions = libraryActions([{ name: 'report', inputSchema: REPORT_SCHEMA }])
  const openEditRerun = async (ui: { container: HTMLElement }, rerender: (nextParams?: Record<string, string>) => Promise<void>) => {
    const runDrawer = ui.container.querySelector('.wf-run-drawer')!
    const moreBtn = runDrawer.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    await act(async () => { moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await flushAct()
    await actClick([...ui.container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Edit args & rerun'))!)
    await rerender()
    const drawer = ui.container.querySelector<HTMLElement>('.wf-lib-drawer')!
    const editor = rulesEditor(drawer)!
    assert.ok(editor.dataset['dateRuleCount'] === '0' && editor.querySelector('.wf-date-rule') === null)
    assert.deepEqual([...drawer.querySelectorAll<HTMLInputElement>('.wf-args-form-fields input[type="date"]')].map((i) => i.value), ['2026-02-01', '2026-02-07'])
    assert.equal(drawer.querySelectorAll('.wf-args-form-fields input[type="date"]').length, 2)
    return drawer
  }
  const mountSeeded = (fn: Parameters<typeof mountLibrary>[2]) => mountLibrary({
    onAction: (_p, id, input) => (id === 'inspect' ? { run: seeded } : id === 'runs' ? { runs: [seeded] } : actions(_p, id, input)),
  }, { run: 'wf_hist' }, fn)

  await mountSeeded(async ({ h, ui, rerender }) => {
    await actClick(submitRunButton(await openEditRerun(ui, rerender)))
    await flushAct()
    assert.deepEqual(runInputs(h), [{ name: 'report', args: { label: 'frozen', startDate: '2026-02-01', endDate: '2026-02-07' } }])
  })

  await mountSeeded(async ({ h, ui, rerender }) => {
    const drawer = await openEditRerun(ui, rerender)
    await actClick(buttonByText(rulesEditor(drawer)!, 'Add rule'))
    await actClick(submitRunButton(drawer))
    await flushAct()
    const rerun = runInputs(h)[0]!
    assert.deepEqual([rerun['args'], rerun['dateRules']], [{ label: 'frozen' }, [{ preset: 'lastNDays', timezone: BROWSER_ZONE, start: '/startDate', end: '/endDate', days: 7 }]])
  })
})
