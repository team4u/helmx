import assert from 'node:assert/strict'
import { test } from 'vitest'
import { inspectProgram, prepareProgram } from '../src/openui/program.js'
import { library } from '../src/openui/library.js'

test('the public registry supplies component, function and action signatures', () => {
  const spec = library.toSpec()
  for (const name of ['Card','Grid','ChoiceGroup','Table','SchemaForm','Sparkline','Heatmap','LineChart','BarChart','DonutChart']) {
    assert.ok(spec.components[name]?.signature.startsWith(name+'('))
  }
  assert.ok(spec.functions?.['Event'])
  for(const name of ['Call','Refresh','Send','Open','Export']) assert.ok(spec.actions?.[name])
})

test('invalid input is diagnosed before controls are made available', () => {
  for (const child of [
    'Button("Click", @Open("javascript:alert(1)"))', 'Button("Click", @Call("no-scope", {}))',
    'Button("Click", @Refresh("test:jobs:list", {}, "result"))', 'Button("Click", @Send("message", null))',
    'Button("Click", @Send("message", $missing))','Button("Click", @Send("message", ""))',
    'Switch("Option",true)', 'TextInput("Password", $result, @Call("test:jobs:go", {}), {secret:true})',
    'TextInput("Password",null,@Send(@Event("value")),{secret:true})',
    'TextInput("Password",null,@Call("test:jobs:go", {}, "result"),{secret:true})',
    'SchemaForm({type:"object",properties:{pass:{type:"string",format:"password"}}},@Send("no"))',
    'Table([],[],{onSelectionChange:@Send("unsafe")})','Grid([], 9)', 'Text("x","bad")',
    'Row([Text("x")],{css:"color: red"})','Text(@Filter([], "name", "eq", 1))',
  ]) {
    const result = inspectProgram(`root = Card([${child}])\n$result = ""`)
    assert.ok(!result.ok && result.issues.some(i=>i.severity==='error'),child)
  }
})

test('official runtime evaluates a bounded filtered list and rejects illegal state names',()=>{
  const data = `root = Card([selector, rows])
$state = "ready"
selector = Select("Mode", [{label:"OK",value:"ready"}], $state)
items = [{title:"A",state:"ready"},{title:"B",state:"other"}]
rows = Column(@Each(@Filter(items, "state", "==", $state), "task", Text(task.title)))`
  const result = prepareProgram(data)
  assert.ok(result.ready,JSON.stringify(result.issues))
  assert.deepEqual([...result.ready.bindKeys],['state'])
  assert.match(JSON.stringify(result.ready.root),/"text":"A"/)
  assert.doesNotMatch(JSON.stringify(result.ready.root),/"text":"B"/)
  assert.ok(!inspectProgram(data.replaceAll('$state','$constructor')).ok)
})
