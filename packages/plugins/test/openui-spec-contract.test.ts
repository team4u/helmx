import assert from 'node:assert/strict'
import { test } from 'vitest'
import { evaluate, type ElementNode } from '@openuidev/lang-core'
import { checkTree, inspectProgram, prepareProgram, singleStep, type ActionCatalog } from '../src/openui/program.js'
import { library } from '../src/openui/library.js'

test('the public registry supplies component, function and action signatures', () => {
  const spec = library.toSpec()
  for (const name of [
    'Card', 'Column', 'Row', 'Grid', 'Box', 'Text', 'Icon', 'Badge', 'Divider', 'ListItem', 'Tile', 'Accordion', 'Tabs',
    'Markdown', 'Metric', 'KeyValue', 'Steps', 'BarList', 'Callout', 'Table',
    'ChoiceGroup', 'Button', 'TextInput', 'Select', 'Switch', 'CheckboxGroup', 'SchemaForm',
    'Sparkline', 'Heatmap', 'LineChart', 'BarChart', 'DonutChart', 'Progress', 'Trend',
  ]) {
    assert.ok(spec.components[name]?.signature.startsWith(name + '('), name)
  }
  assert.ok(spec.functions?.['Event'])
  for (const name of ['Call', 'Refresh', 'Send', 'Open', 'Export']) assert.ok(spec.actions?.[name])
})

test('invalid input is diagnosed before controls are made available', () => {
  for (const child of [
    'Button("Click", @Open("javascript:alert(1)"))',
    'Button("Click", @Call("no-scope", {}))',
    'Button("Click", @Refresh("test:jobs.list", {}, "result"))',
    'Button("Click", @Send("message", null))',
    'Button("Click", @Send("message", $missing))',
    'Button("Click", @Send("message", ""))',
    'Switch("Option",true)',
    'TextInput("Password", $result, @Call("test:jobs.go", {}), {secret:true})',
    'TextInput("Password",null,@Send(@Event("value")),{secret:true})',
    'TextInput("Password",null,@Call("test:jobs.go", {}, "result"),{secret:true})',
    'SchemaForm({type:"object",properties:{pass:{type:"string",format:"password"}}},@Send("no"))',
    'Table([],[],{onSelectionChange:@Send("unsafe")})',
    'Grid([], 9)',
    'Text("x","bad")',
    'Row([Text("x")],{css:"color: red"})',
    'Text(@Filter([], "name", "eq", 1))',
  ]) {
    const result = inspectProgram(`root = Card([${child}])\n$result = ""`)
    assert.ok(!result.ok && result.issues.some(i => i.severity === 'error'), child)
  }
})

test('official runtime evaluates a bounded filtered list and rejects illegal state names', () => {
  const data = `root = Card([selector, rows])
$state = "ready"
selector = Select("Mode", [{label:"OK",value:"ready"}], $state)
items = [{title:"A",state:"ready"},{title:"B",state:"other"}]
rows = Column(@Each(@Filter(items, "state", "==", $state), "task", Text(task.title)))`
  const result = prepareProgram(data)
  assert.ok(result.ready, JSON.stringify(result.issues))
  assert.deepEqual([...result.ready.bindKeys], ['state'])
  assert.match(JSON.stringify(result.ready.root), /"text":"A"/)
  assert.doesNotMatch(JSON.stringify(result.ready.root), /"text":"B"/)
  assert.ok(!inspectProgram(data.replaceAll('$state', '$constructor')).ok)
})

const catalog: ActionCatalog = {
  validTarget: () => false,
  getActionManifest(id) {
    if (!['test.read', 'test.write', 'test.internal'].includes(id)) return
    return {
      pluginId: 'test', id: id.slice(5), description: 'Test action', outputSchema: {},
      visibility: id === 'test.internal' ? 'internal' : 'public', readOnly: id === 'test.read',
      inputSchema: id === 'test.write' ? { properties: { token: { type: 'string', 'x-helmx': { secret: true } } } } : {},
    }
  },
}

test('inactive branches and orphan declarations cannot hide action or binding violations', () => {
  const hidden = (child: string) => `root = Card([$show ? TextInput("Name", $name) : hidden])
$show = true
$name = ""
$result = {}
hidden = ${child}`
  for (const [child, diagnostic] of [
    ['Button("x", @Call("test.unknown", {}))', /Unknown action/],
    ['Button("x", @Call("test.internal", {}))', /Internal action/],
    ['Button("x", @Call("test.write", {}, "name"))', /cannot be an input/],
    ['Button("x", @Call("test.write", {}, "missing"))', /Undeclared binding/],
    ['Button("x", @Set($missing, 1))', /Undeclared binding/],
    ['Button("x", @Refresh("test.read", {}, "result"))', /root Card/],
    ['SchemaForm({}, @Send("go"), {bind:"missing"})', /Undeclared binding/],
    ['SchemaForm({}, @Call("test.write", {}, "result"), {bind:"result"})', /cannot be an input/],
    ['Switch("x", $missing)', /Undeclared binding/],
  ] as const) {
    const result = inspectProgram(hidden(child), false, catalog)
    assert.ok(!result.ok, child)
    assert.match(result.issues[0]!.message, diagnostic, child)
  }
  const refresh = `root = Card([], "Refresh", true ? @Refresh("test.read", {}, "result") : other)
$result = []
other = @Refresh("test.write", {}, "result")`
  assert.match(inspectProgram(refresh, false, catalog).issues[0]!.message, /read-only/)
  assert.match(inspectProgram('root = Card([])\nunused = @Call("test.unknown", {})', false, catalog).issues[0]!.message, /Unknown action/)
})

test('binding discovery includes inactive controls and aliases but never pins submitted forms', () => {
  const { ready, issues } = prepareProgram(`root = Card([$flag ? Switch("Flag",$flag) : TextInput("Name",alias), form])
$flag = true
$name = ""
alias = $name
$payload = {}
form = SchemaForm({type:"object",properties:{}}, @Send("ok"), {bind:"payload"})`)
  assert.ok(ready, JSON.stringify(issues))
  assert.deepEqual(ready.bindKeys, new Set(['flag', 'name']))
  ready.write('name', 'saved')
  ready.write('flag', false)
  assert.equal(ready.get('name'), 'saved')
  assert.doesNotThrow(() => checkTree(ready.render(), ready.view.store, ready.defaults))
})

test('ternary control assignments reserve both input slots and never declare a synthetic $value', () => {
  const code = `root = Card([TextInput("Name", $flag ? ($x = $value) : ($y = $value))])
$flag = true
$x = "a"
$y = "b"`
  const { ready, issues } = prepareProgram(code)
  assert.ok(ready, JSON.stringify(issues))
  assert.deepEqual(ready.bindKeys, new Set(['x', 'y']))
  assert.throws(() => ready.write('value', 'synthetic'), /undeclared/)
  assert.ok(!inspectProgram(`${code}\nother = @Call("test.write", {}, "y")`).ok)
})

test('secret mode and its receiving action are fixed before an inactive input is shown', () => {
  const action = '@Call("test.write", {token:@Event("value")})'
  const source = (
    options: string,
    submit = action,
    value = 'null',
  ) => `root = Card([true ? Text("ok") : TextInput("Password", ${value}, ${submit}, ${options})])
$flag = true
$settings = {secret:true}
$out = ""`
  const fixed = '{secret:true}'
  const accepted = inspectProgram(source(fixed), false, catalog)
  assert.ok(accepted.ok, JSON.stringify(accepted.issues))
  for (const code of [
    source('{secret:$flag}'),
    source('$settings'),
    source('$flag ? {secret:true} : {}'),
    source(fixed, `$flag ? ${action} : @Send("no")`),
    source(fixed, action, '"default"'),
    source(fixed, action, '$out'),
    source(fixed, '@Call("test.write", {token:@Event("value")}, "out")'),
    source(fixed, '@Send(@Event("value"))'),
    source(fixed, '@Call("test.write", {name:@Event("value")})'),
    source(fixed, '@Call("test.read", {token:@Event("value")})'),
    source(fixed, '@Call("test.write", {})'),
    source('{secret:true,inputType:$out}'),
    source('{secret:true,disabled:$flag}'),
  ]) {
    const result = inspectProgram(code, false, catalog)
    assert.ok(!result.ok && result.issues.some(issue => issue.severity === 'error'), code)
  }
})

test('object defaults, deferred Set, Reset, action results and form writes all retain value and sibling fields', () => {
  const { ready, issues } = prepareProgram(`root = Card([Text($data.name), Text($data.value), submit, update, reset, form])
$data = {value:1,name:"initial"}
submit = Button("Submit", @Call("test.write", {data:$data}))
update = Button("Update", @Set($data, {value:$data.value + 1, name:"set"}))
reset = Button("Reset", @Reset($data))
form = SchemaForm({type:"object",properties:{}}, @Send("ok"), {bind:"data",initialValues:$data})`)
  assert.ok(ready, JSON.stringify(issues))
  function verify(expected: { value: number; name: string }) {
    const root = ready!.render()
    checkTree(root, ready!.view.store, ready!.defaults)
    const children = root.props['children'] as ElementNode[]
    assert.deepEqual(ready!.get('data'), expected)
    assert.deepEqual(
      children.slice(0, 2).map(child => child.props['text']),
      [expected.name, expected.value],
    )
    const step = singleStep(children[2]!.props['action'])
    assert.ok(step.type === 'custom_action')
    assert.deepEqual(step.params['input'], { data: expected })
    assert.deepEqual((children[5]!.props['config'] as Record<string, unknown>)['initialValues'], expected)
    return children
  }
  const initial = { value: 1, name: 'initial' }
  const children = verify(initial)
  const update = singleStep(children[3]!.props['action'])
  assert.ok(update.type === 'set')
  ready.write(update.target.slice(1), evaluate(update.valueAST, ready.view.evaluationContext))
  verify({ value: 2, name: 'set' })
  ready.write('data', { value: 9, name: 'after' })
  verify({ value: 9, name: 'after' })
  const reset = singleStep(children[4]!.props['action'])
  assert.ok(reset.type === 'reset')
  for (const key of reset.targets) ready.write(key.slice(1), ready.defaults[key])
  verify(initial)
})

test('writes bound the current state across all branches before notifying the official store', () => {
  const { ready, issues } = prepareProgram(`root = Card([TextInput("Input", $x), Text($flag ? s10 : "hidden")])
$x = ""
$flag = false
s0 = $x
${Array.from({ length: 10 }, (_, i) => `s${i + 1} = s${i} + s${i}`).join('\n')}`)
  assert.ok(ready, JSON.stringify(issues))
  let notifications = 0
  const unsubscribe = ready.view.store.subscribe(() => notifications++)
  assert.throws(() => ready.write('x', 'x'.repeat(1000)), /character budget/)
  assert.equal(ready.get('x'), '')
  assert.equal(notifications, 0)
  ready.write('x', 'ok')
  ready.write('flag', true)
  assert.equal(notifications, 2)
  const children = ready.render().props['children'] as ElementNode[]
  assert.equal(children[1]!.props['text'], 'ok'.repeat(1024))
  unsubscribe()
})

test('runtime budgets admit shared table and chart rows and account for previously written slots', () => {
  const { ready, issues } = prepareProgram(`root = Card([Table($rows), LineChart($rows,"label",[{field:"value"}]), Text($a + $b)])
$rows = []
$a = ""
$b = ""`)
  assert.ok(ready, JSON.stringify(issues))
  const rows = Array.from({ length: 500 }, (_, i) => ({ label: `Day ${i}`, value: i }))
  ready.write('rows', rows)
  const root = ready.render()
  checkTree(root, ready.view.store, ready.defaults)
  const children = root.props['children'] as ElementNode[]
  assert.deepEqual(children[0]!.props['rows'], rows)
  assert.deepEqual(children[1]!.props['data'], rows)
  ready.write('a', 'a'.repeat(150_000))
  assert.throws(() => ready.write('b', 'b'.repeat(150_000)), /character budget/)
  assert.equal(ready.get('b'), '')
  ready.write('a', '')
  ready.write('b', 'b'.repeat(150_000))
})

test('a mutable filter budgets comparisons by row count and rejects an oversized search before evaluation', () => {
  const { ready, issues } = prepareProgram(`root = Card([Table(@Filter($rows,"name","contains",$search))])
$rows = []
$search = ""`)
  assert.ok(ready, JSON.stringify(issues))
  const row = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, i]))
  ready.write(
    'rows',
    Array.from({ length: 500 }, (_, i) => ({ ...row, name: `Day ${i}` })),
  )
  ready.write('search', 'a'.repeat(60))
  assert.throws(() => ready.write('search', 'a'.repeat(1100)), /character budget/)
  assert.equal(ready.get('search'), 'a'.repeat(60))
  assert.doesNotThrow(() => checkTree(ready.render(), ready.view.store, ready.defaults))
})

test('per-component budgets also apply to data outside of @Each', () => {
  const options = Array.from({ length: 501 }, (_, i) => ({ label: 'Item', value: String(i) }))
  for (const code of [
    `root = Card([Sparkline([${Array(501).fill(1)}])])`,
    `root = Card([ChoiceGroup(${JSON.stringify(options)}, $item)])\n$item = "0"`,
    `root = Card([Table([{label:"${'长'.repeat(2001)}"}])])`,
  ])
    assert.ok(!inspectProgram(code).ok)
})

test('gesture fields follow the originating slot through aliases and inactive branches', () => {
  for (const component of [
    'Card([], "Status", @Refresh("test.read", @Event("form"), "out"))',
    'Card([true ? Text("ready") : Button("go", @Call("test.read", args))])',
    'Card([Switch("enable", $flag, @Set($out, @Event("row")))])',
    'Card([Table([], [], {batchActions:[{label:"go",action:@Call("test.read", {id:@Event("row.id")})}]})])',
    'Card([BarChart([], "day", [], {onSelect:@Set($out, @Event("selection.keys"))})])',
  ]) {
    const code = `root = ${component}\n$out = {}\n$flag = false` + (component.includes('args') ? '\nargs = {name:field}\nfield = @Event("value")' : '')
    const result = inspectProgram(code, false, catalog)
    assert.equal(result.issues[0]?.code, 'invalid_event', code)
    assert.equal(result.issues[0]?.line, component.includes('args') ? 5 : 1)
  }
})

test('a nested or conditional secret contract cannot enable an ordinary draft or dispatch', () => {
  const token = { type: 'string', 'x-helmx': { secret: true } }
  const code = `root = Card([TextInput("Token", $draft), Button("save", @Call("test.write", {config:{token:$draft}}))])
$draft = ""`
  const { ready } = prepareProgram(code, false, catalog)
  assert.ok(ready)
  for (const inputSchema of [
    { properties: { config: { properties: { token } } } },
    { oneOf: [{ properties: { token } }, { type: 'object' }] },
    { properties: { config: { items: token } } },
    { properties: { config: { anyOf: [token, { type: 'null' }] } } },
  ]) {
    const changed = { ...catalog, getActionManifest: (id: string) => ({ ...catalog.getActionManifest(id)!, inputSchema }) }
    const checked = prepareProgram(code, false, changed)
    assert.ok(!checked.ready)
    assert.equal(checked.issues[0]?.code, 'invalid_secret')
    assert.throws(() => checkTree(ready.render(), ready.view.store, ready.defaults, changed), /secret/i)
  }
})
