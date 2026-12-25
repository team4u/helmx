import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { buttonByText, mustQuery } from '@helmx/test-kit/dom'
import { parseNumericInput, resolveCheckboxSubmitMode } from '../src/openui/client/control-model.js'
import { setupOpenUiFixtures } from './helpers/openui-fixtures.js'

const { mount, dom, pickOption, respondToDialog } = await setupOpenUiFixtures()

const messages = {
  required: 'Enter a number', nan: 'Not a valid number', integer: 'Must be an integer',
  min: (min: number, unit: string) => `Must be at least ${min}${unit}`, max: (max: number, unit: string) => `Must be at most ${max}${unit}`,
  step: (step: number, unit: string) => `Must be a multiple of ${step}${unit}`,
}

test('control-model 纯函数：数字预算输入和勾选提交模式', () => {
  assert.deepEqual(parseNumericInput('', { integer: true }, messages), { ok: false, reason: 'empty', message: 'Enter a number' })
  assert.deepEqual(parseNumericInput('abc', {}, messages), { ok: false, reason: 'nan', message: 'Not a valid number' })
  assert.deepEqual(parseNumericInput('2.5', { integer: true }, messages), { ok: false, reason: 'integer', message: 'Must be an integer' })
  assert.deepEqual(parseNumericInput('0.5', { min: 1, max: 10, unit: 'GB' }, messages), { ok: false, reason: 'min', message: 'Must be at least 1GB' })
  assert.deepEqual(parseNumericInput('11', { min: 1, max: 10, unit: 'GB' }, messages), { ok: false, reason: 'max', message: 'Must be at most 10GB' })
  assert.deepEqual(parseNumericInput('7', { min: 0, step: 5 }, messages), { ok: false, reason: 'step', message: 'Must be a multiple of 5' })
  assert.deepEqual(parseNumericInput('10', { min: 1, max: 10 }, messages), { ok: true, value: 10 })
  assert.deepEqual(parseNumericInput(' 4.25 ', {}, messages), { ok: true, value: 4.25 })

  assert.equal(resolveCheckboxSubmitMode(undefined), 'deferred')
  assert.equal(resolveCheckboxSubmitMode('change'), 'change')
  assert.equal(resolveCheckboxSubmitMode('other'), 'deferred')
})

test('Select 乐观更新、在途禁用、失败回滚，重试派发原选择', async (t) => {
  const request = deferred<unknown>()
  let attempts = 0
  const h = await mount(t, `root = Card([selector, Text("mode=" + $mode)])
$mode = "a"
selector = Select("Mode", [{label:"Alpha",value:"a"},{label:"Beta",value:"b"}], $mode, @Call("test:settings:save",{mode:@Event("value")}))`, {
    invoke: async () => ++attempts === 1 ? request.promise : { ok: true },
  })
  const trigger = () => mustQuery<HTMLButtonElement>(h.container, 'button.helmx-select-trigger')
  assert.match(trigger().textContent, /Alpha/)
  await pickOption(h.container, 'Beta')
  assert.ok(trigger().disabled)
  assert.match(trigger().textContent, /Beta/)
  assert.match(h.container.textContent, /mode=b/)
  await dom.actClick(trigger())
  assert.equal(h.calls.length, 1)
  await dom.actRender(() => request.reject(new Error('node offline')))
  assert.match(h.container.textContent, /node offline/)
  assert.match(h.container.textContent, /mode=a/)
  assert.match(trigger().textContent, /Alpha/)
  assert.equal(trigger().disabled, false)
  await dom.actClick(buttonByText(h.container, 'Retry'))
  assert.deepEqual(h.calls.map(call => call.input), [{ mode: 'b' }, { mode: 'b' }])
  assert.doesNotMatch(h.container.textContent, /node offline/)
})

test('只读预览禁用 Switch、机密输入和提交按钮', async (t) => {
  const h = await mount(t, `root = Card([Switch("Auto", $auto, @Send("toggle")), token])
$auto = false
token = TextInput("Token", null, @Call("test:settings:save",{token:@Event("value")}), {secret:true})`, { readOnlyPreview: true })
  const sw = mustQuery<HTMLButtonElement>(h.container, '[role="switch"]')
  const secret = mustQuery<HTMLInputElement>(h.container, 'input[type="password"]')
  const submit = buttonByText(h.container, 'Submit')
  assert.ok(sw.disabled && secret.disabled && submit.disabled)
  await dom.actClick(sw)
  await dom.actClick(submit)
  assert.equal(sw.getAttribute('aria-checked'), 'false')
  assert.match(h.container.textContent, /Read-only preview/)
  assert.deepEqual(h.sends, [])
  assert.deepEqual(h.calls, [])
})

test('CheckboxGroup 默认延后至 Apply，一次提交完整选择', async (t) => {
  const h = await mount(t, `root = Card([tags, Text("saved=" + @Count($tags))])
$tags = []
tags = CheckboxGroup("Tags", [{label:"X",value:"x"},{label:"Y",value:"y"}], $tags, @Call("test:settings:save",{tags:@Event("value")}))`)
  const boxes = h.container.querySelectorAll('[role="checkbox"]')
  await dom.actClick(boxes[0])
  await dom.actClick(boxes[1])
  assert.equal(h.calls.length, 0)
  assert.match(h.container.textContent, /saved=0/)
  await dom.actClick(buttonByText(h.container, 'Apply'))
  assert.deepEqual(h.calls, [{ pluginId: 'test:settings', actionId: 'save', input: { tags: ['x', 'y'] }, conversationId: 19 }])
  assert.match(h.container.textContent, /saved=2/)
})

test('CheckboxGroup submitOn change 连续勾选与取消都会更新绑定和动作参数', async (t) => {
  const h = await mount(t, `root = Card([tags, Text("saved=" + @Count($tags))])
$tags = []
tags = CheckboxGroup("Tags", [{label:"X",value:"x"}], $tags, @Call("test:settings:save",{tags:@Event("value")}), {submitOn:"change"})`)
  const checkbox = () => mustQuery(h.container, '[role="checkbox"]')
  await dom.actClick(checkbox())
  assert.equal(checkbox().getAttribute('aria-checked'), 'true')
  assert.match(h.container.textContent, /saved=1/)
  await dom.actClick(checkbox())
  assert.equal(checkbox().getAttribute('aria-checked'), 'false')
  assert.match(h.container.textContent, /saved=0/)
  assert.deepEqual(h.calls.map(call => call.input), [{ tags: ['x'] }, { tags: [] }])
})

test('Button 声明确认文案或使用 danger 都须确认，取消不派发', async (t) => {
  const h = await mount(t, `root = Card([publish, purge])
publish = Button("Publish", @Call("test:deploy:publish",{}), {confirm:"Publish to production?"})
purge = Button("Purge", @Send("purge","conversation:23","reject"), {variant:"danger"})`)
  const publish = buttonByText(h.container, /^Publish$/)
  await dom.actClick(publish)
  assert.match(document.body.textContent, /Publish to production\?/)
  assert.equal(h.calls.length, 0)
  await respondToDialog('Cancel')
  assert.equal(h.calls.length, 0)
  await dom.actClick(publish)
  await respondToDialog('Confirm')
  assert.deepEqual(h.calls, [{ pluginId: 'test:deploy', actionId: 'publish', input: {}, conversationId: 19 }])
  await dom.actClick(buttonByText(h.container, /^Purge$/))
  assert.deepEqual(h.sends, [])
  await respondToDialog('Confirm')
  assert.deepEqual(h.sends, [{ conversationId: 23, text: 'purge', whenBusy: 'reject' }])
})

test('数字预算输入越界和步进错误原位提示，合法值通过 Enter 以数字提交', async (t) => {
  const code = `root = Card([budget])
$budget = ""
budget = TextInput("Budget", $budget, @Call("test:settings:budget",{gb:@Event("value")}), {inputType:"number",min:1,max:10,step:1,unit:"GB"})`
  const h = await mount(t, code)
  const input = mustQuery<HTMLInputElement>(h.container, 'input[type="number"]')
  assert.equal(input.min, '1')
  assert.equal(input.max, '10')
  assert.match(h.container.textContent, /GB/)
  await dom.actType(input, '11')
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.equal(h.calls.length, 0)
  assert.match(h.container.textContent, /Must be at most 10GB/)
  await dom.actType(input, '2.5')
  await dom.actKey(input, 'Enter')
  assert.equal(h.calls.length, 0)
  assert.match(h.container.textContent, /Must be an integer|multiple/)
  await dom.actType(input, '4')
  await dom.actKey(input, 'Enter', { isComposing: true })
  assert.equal(h.calls.length, 0)
  await dom.actKey(input, 'Enter')
  assert.deepEqual(h.calls, [{ pluginId: 'test:settings', actionId: 'budget', input: { gb: 4 }, conversationId: 19 }])

  const zh = await mount(t, code, { locale: 'zh-CN' })
  await dom.actType(zh.container.querySelector('input'), '11')
  await dom.actClick(buttonByText(zh.container, '提交'))
  assert.match(zh.container.textContent, /不能大于 10GB/)
  assert.equal(zh.calls.length, 0)
})

test('机密输入仅向 @Call 提交当前草稿，错误脱敏，编辑后清除重试入口，不写入可保存参数', async (t) => {
  const edits: unknown[] = []
  let attempts = 0
  const h = await mount(t, `root = Card([TextInput("Name", $name), token])
$name = ""
token = TextInput("Token", null, @Call("test:settings:save",{token:@Event("value")}), {secret:true})`, {
    onStateChange: state => edits.push(state),
    invoke: async () => {
      if (++attempts < 3) throw new Error('rejected first-value')
      return { token: 'second-value' }
    },
  })
  await dom.actType(h.container.querySelector<HTMLInputElement>('input[type="text"]'), 'demo')
  const input = mustQuery<HTMLInputElement>(h.container, 'input[type="password"]')
  await dom.actType(input, 'first-value')
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.match(h.container.textContent, /Secret submission failed/)
  assert.doesNotMatch(h.container.textContent, /first-value/)
  await dom.actClick(buttonByText(h.container, 'Retry'))
  assert.match(h.container.textContent, /Secret submission failed/)
  await dom.actType(input, 'second-value')
  assert.doesNotMatch(h.container.textContent, /Secret submission failed|Retry/)
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.deepEqual(h.calls.map(call => call.input), [{ token: 'first-value' }, { token: 'first-value' }, { token: 'second-value' }])
  assert.deepEqual(edits, [{ name: 'demo' }])
  assert.doesNotMatch(JSON.stringify(h.notices) + h.container.textContent, /first-value|second-value/)
  assert.deepEqual(h.sends, [])
})

test('本地 Switch 控制条件子树，数字输入驱动预算余量，隐藏再显示保留绑定值', async (t) => {
  const h = await mount(t, `root = Card([Switch("Advanced", $show), $show ? details : null, Text("always-visible")])
$show = false
$spent = 35
details = Column([amount, Metric("Budget left", 100 - $spent, {format:"integer",suffix:" GB"})])
amount = TextInput("Spent", $spent, @Set($spent,@Event("value")), {inputType:"number",min:0,max:100})`)
  const toggle = () => dom.actClick(h.container.querySelector('[role="switch"]'))
  assert.match(h.container.textContent, /always-visible/)
  assert.doesNotMatch(h.container.textContent, /Budget left/)
  await toggle()
  assert.match(h.container.textContent, /Budget left/)
  assert.match(h.container.textContent, /65\s*GB/)
  await dom.actType(h.container.querySelector('input'), '45')
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.match(h.container.textContent, /55\s*GB/)
  await toggle()
  assert.ok(h.container.querySelector('input') === null)
  await toggle()
  assert.equal(mustQuery<HTMLInputElement>(h.container, 'input').value, '45')
  assert.deepEqual(h.calls, [])
})

test('Metric 使用共享的百分比、货币、前缀与纯文本格式', async (t) => {
  const h = await mount(t, `root = Card([Grid([ratio, cost, Metric("Plain", "raw-text")], 2)])
ratio = Metric("Ratio", 0.4269, {format:"percent",decimals:1})
cost = Metric("Cost", 1234.5, {format:"currency",prefix:"约 "})`)
  assert.match(h.container.textContent, /42\.7%/)
  assert.match(h.container.textContent, /约 \$1,234\.50/)
  assert.match(h.container.textContent, /raw-text/)
  assert.doesNotMatch(h.container.textContent, /NaN/)
})

test('TextInput 的 disabled 和 readOnly 同时禁用输入与提交', async (t) => {
  const h = await mount(t, `root = Card([locked, info])
locked = TextInput("Locked", "", @Send("locked"), {disabled:true})
info = TextInput("Read only", "", @Send("info"), {readOnly:true})`)
  const inputs = [...h.container.querySelectorAll('input')]
  assert.equal(inputs.length, 2)
  assert.ok(inputs.every(el => el.disabled && el.type === 'text'))
  const buttons = [...h.container.querySelectorAll('button')].filter(button => button.textContent === 'Submit')
  assert.equal(buttons.length, 2)
  for (const button of buttons) {
    assert.ok(button.disabled)
    await dom.actClick(button)
  }
  assert.deepEqual(h.sends, [])
})

test('不支持的输入类型和不安全的机密目的地不能生成可操作控件', async (t) => {
  for (const control of [
    'TextInput("Token", null, @Call("test:settings:save",{}), {inputType:"password"})',
    'TextInput("Color", "", @Send("save"), {inputType:"color"})',
    'TextInput("Token", null, @Send(@Event("value")), {secret:true})',
    'TextInput("Token", $token, @Call("test:settings:save",{}), {secret:true})',
  ]) {
    const h = await mount(t, `root = Card([${control}])${control.includes('$token') ? '\n$token = ""' : ''}`)
    assert.ok(h.container.querySelector('input') === null, control)
    assert.ok(mustQuery(h.container, '[role="alert"]').textContent.length > 0)
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.sends, [])
  }
})

test('绑定开关控制导航按钮可用性，无效动作不能留下可执行的按钮', async (t) => {
  const targets: unknown[] = []
  const h = await mount(t, `root = Card([Switch("Enable", $enabled), open])
$enabled = false
open = Button("Open report", @Open("conversation:27", true), {disabled:!$enabled})`, {
    host: { openTarget: (target, options) => { targets.push({ target, options }) } },
  })
  const button = () => buttonByText(h.container, /^Open report$/)
  assert.ok(button().disabled)
  await dom.actClick(button())
  assert.deepEqual(targets, [])
  await dom.actClick(h.container.querySelector('[role="switch"]'))
  assert.equal(button().disabled, false)
  await dom.actClick(button())
  assert.deepEqual(targets, [{ target: 'conversation:27', options: { split: true } }])
  await h.render('root = Card([Button("Publish", @Call("test:deploy:publish", {}, "undeclared"))])')
  assert.ok(mustQuery(h.container, '[role="alert"]').textContent.length > 0)
  assert.ok(![...h.container.querySelectorAll('button')].some(el => el.textContent === 'Publish'))
  assert.deepEqual(h.calls, [])
})

test('Tabs 与 Accordion 切换后保留绑定草稿，未访问的页签不挂载表单', async (t) => {
  const h = await mount(t, `root = Card([tabs])
$note = ""
accordion = Accordion([TextInput("Note", $note)], "More", true)
tabs = Tabs([{label:"Edit",children:[accordion]},{label:"Preview",children:[Text("draft=" + $note)]},{label:"Other",children:[TextInput("Other field", $other)]}])
$other = ""`)
  const field = () => mustQuery<HTMLInputElement>(h.container, 'input')
  assert.equal(h.container.querySelectorAll('input').length, 1)
  assert.doesNotMatch(h.container.textContent, /Other field|draft=/)
  await dom.actType(field(), 'keep-me')
  const more = buttonByText(h.container, 'More')
  await dom.actClick(more)
  assert.equal(more.getAttribute('aria-expanded'), 'false')
  await dom.actClick(more)
  assert.equal(field().value, 'keep-me')
  const selectTab = async (name: string) => {
    const tab = buttonByText(h.container, name)
    await dom.actEvent(tab, new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    await dom.actClick(tab)
  }
  await selectTab('Preview')
  assert.match(h.container.textContent, /draft=keep-me/)
  assert.doesNotMatch(h.container.textContent, /Other field/)
  await selectTab('Edit')
  assert.equal(field().value, 'keep-me')
})

test('retrying a dangerous action requires a fresh confirmation', async t => {
  const h = await mount(t, 'root = Card([Button("Remove", @Call("test:jobs:remove",{}), {variant:"danger"})])', {
    invoke: async () => { throw new Error('offline') },
  })
  await dom.actClick(buttonByText(h.container, 'Remove'))
  await respondToDialog('Confirm')
  await dom.actClick(buttonByText(h.container, 'Retry'))
  await respondToDialog('Cancel')
  assert.equal(h.calls.length, 1)
})

test('numeric submission and pinned input preserve the value type', async t => {
  const states: unknown[] = []
  const h = await mount(t, `root = Card([field, Text("next=" + ($n + 1))])
$n = 0
field = TextInput("N",$n,@Call("test:jobs:save",{n:@Event("value")}),{inputType:"number"})`, { onStateChange: s => states.push(s) })
  await dom.actType(h.container.querySelector('input'), '5')
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.match(h.container.textContent, /next=6/)
  assert.deepEqual(states, [{n:5}])
})

test('only the receiving schema can authorize a single top-level secret field', async t => {
  const code = (id:string, input:string) => `root = Card([TextInput("Token", null, @Call("${id}",${input}), {secret:true})])`
  const h = await mount(t, code('core:conversations:send','{text:@Event("value")}'))
  assert.ok(!h.container.querySelector('input'))
  for (const payload of ['{text:@Event("value")}', '{token:@Event("value"), text:@Event("value")}', '{token:{nested:@Event("value")}}']) {
    await h.render(code('test:settings:save',payload))
    assert.ok(!h.container.querySelector('input'))
  }
  await h.render(code('test:settings:save','{token:@Event("value")}'))
  const field = mustQuery<HTMLInputElement>(h.container, 'input[type="password"]')
  assert.equal(field.value, '')
  await dom.actClick(buttonByText(h.container,'Submit'))
  assert.equal(h.calls.length, 0)
})


test('the action schema is checked again immediately before sending a secret', async t => {
  let enabled = true
  const h = await mount(t, 'root = Card([TextInput("Token", null, @Call("test:settings:save", {token:@Event("value")}), {secret:true})])', {
    host: { getActionManifest: () => enabled ? {
      id: 'save', pluginId: 'test:settings', description: 'Receive a token', outputSchema: {},
      inputSchema: {type:'object',properties:{token:{type:'string','x-helmx':{secret:true}}}},
    } : undefined },
  })
  await dom.actType(h.container.querySelector('input'), 'example')
  enabled = false
  await dom.actClick(buttonByText(h.container, 'Submit'))
  assert.equal(h.calls.length, 0)
  assert.doesNotMatch(h.container.textContent, /example/)
})

test('a failed secret submission can request a fix without forwarding the draft or remote exception', async t => {
  const code = `root = Card([token])
token = TextInput("Token", null, @Call("test:settings:save", {token:@Event("value")}), {secret:true})`
  const h = await mount(t, code, { invoke: async () => { throw new Error('external-error: sensitive-draft') } })
  await dom.actType(h.container.querySelector('input'), 'sensitive-draft')
  await dom.actClick(buttonByText(h.container, 'Submit'))
  await dom.actClick(buttonByText(h.container, 'Technical details'))
  assert.doesNotMatch(h.container.textContent, /sensitive-draft|external-error/)
  await dom.actClick(buttonByText(h.container, 'Request regeneration'))
  assert.equal(h.sends.length, 0)
  await dom.actClick(buttonByText(document, 'Send request'))
  assert.ok(h.sends[0]!.text.includes(code))
  assert.doesNotMatch(h.sends[0]!.text, /sensitive-draft|external-error/)
  assert.equal(h.calls.length, 1)
})
