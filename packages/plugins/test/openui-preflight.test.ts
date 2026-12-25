import assert from 'node:assert/strict'
import { action, buildMessage, createLibrary, defineAction, defineComponent, defineFunction } from '@openuidev/lang-core'
import { test } from 'vitest'
import { z } from 'zod/v4'
import { OPENUI_LIMITS, preflight } from '../src/openui/preflight.js'

const library = createLibrary({
  root: 'Stack',
  components: [
    defineComponent({ name: 'Text', props: z.object({ body: z.string() }), component: null, description: '' }),
    defineComponent({ name: 'Stack', props: z.object({ children: z.array(z.unknown()) }), component: null, description: '' }),
    defineComponent({ name: 'SchemaForm', props: z.object({ schema: z.object({}), action: action() }), component: null, description: '' }),
    defineComponent({ name: 'Button', props: z.object({ label: z.string(), action: action() }), component: null, description: '' }),
  ],
  actions: [defineAction({ name: 'Call', description: '', params: z.object({ id: z.string(), input: z.unknown().optional() }) })],
  functions: [defineFunction({
    name: 'Event', description: '', params: z.object({ path: z.string() }), returns: z.unknown(),
    fn: () => assert.fail('Preflight must never execute library functions'),
  })],
})

function accept(code: string, streaming = false) {
  const result = preflight(code, library, streaming)
  assert.deepEqual(result.issues.filter(i => i.severity === 'error'), [])
  return result
}

// A call to createParser needs this schema. Reject dangerous programs before
// requesting it, even if the dangerous statement is orphaned or a state default.
function denyBeforeParser(code: string, expected?: string) {
  let requested = false
  const result = preflight(code, { ...library, toJSONSchema() { requested = true; return library.toJSONSchema() } })
  assert.equal(requested, false, code.slice(0, 100))
  assert.equal(result.program, '')
  assert.ok(result.issues.some(i => i.severity === 'error' && i.path && i.message && (!expected || i.code === expected)), JSON.stringify(result.issues))
}

const rows = (length: number) => `[${Array(length).fill('1').join(',')}]`

test('preflight admits bounded selections, both iterator spellings, scoped actions and registered functions', () => {
  const code = `root = Stack([controls, list, Text($status + " · " + @Count(visible))])
$status = "all"
controls = Stack([Button("done", @Set($status, "done")), Button("all", @Reset($status))])
tasks = [{title:"a",status:"done"},{title:"b",status:"open"}]
visible = $status == "all" ? tasks : @Filter(tasks, "status", "==", $status)
list = Stack(@Each(visible, "row", Button(row.title, @Call("plugin.run", {id: row.title, value: row.status}))))`
  const result = accept(code)
  assert.equal(result.program, code)
  assert.equal(result.nodes, 8)
  assert.deepEqual(result.components, ['Stack', 'Button', 'Text'])
  assert.equal(accept('root = Stack(@Each(@Filter([{k:1}], "k", "==", 1), x, Text("" + x.k)))').nodes, 2)
  assert.equal(accept('root = Stack(@Each([1,2], x, Stack(@Each([3,4], y, Text("" + x + y)))))').nodes, 7)
})

test('preflight holds incomplete tails and forward references, then recovers with the next snapshot', () => {
  const first = 'root = Text("# /// ( [")'
  assert.equal(accept('', true).program, '')
  for (const tail of ['r', 'ro =', 'ro = T', 'ro = "abc', 'ro = Text("ok"', 'ro = [\n1,', 'ro = true ?', 'ro = 1 +', 'ro = 1.2e-', 'ro = Text("x\\']) {
    const code = `${first}\n${tail}`
    assert.equal(accept(code, true).program, first)
    assert.ok(preflight(code, library).issues.some(i => i.severity === 'error'))
  }
  const partial = 'root = Stack([item])\nitem = Text("he'
  assert.equal(accept(partial, true).program, 'root = Stack([item])')
  assert.equal(accept(`${partial}llo")`, true).nodes, 2)
  assert.equal(accept('root = Stack([\n Text(\'hi\'), // "(\n]) # [').nodes, 2)
  assert.ok(preflight('root = Missing()', library, true).issues.some(i => i.severity === 'error'))
})

test('preflight reports statements discarded or repaired by the tolerant parser', () => {
  for (const code of ['', 'not a statement\nroot = Text("x")', 'root = Text("x")\ninvalid',
    'root=Text("x")\nroot=Text("y")', 'root = Text("x") Text("y")', 'root = Text("x" "y")',
    'root = Text("x"]', 'root = Text("a") +', 'root = Text("x");', 'root = Text(1e999)',
    'root = Text(missing)', 'root = Text("x")\nunused = Missing()', 'root = @Unknown()',
    'root = Button("x", @Set("x", 0))', 'root = Button("x", @Reset())']) {
    denyBeforeParser(code)
  }
})

test('preflight reports schema errors including template positions and action arguments', () => {
  for (const code of ['root = Text(5)', 'root = Text()', 'root = Text("a",2)', 'root = Stack("text")',
    'root = Stack(@Each([1], x, Text(42)))', 'root = Stack(@Each([1], x, Text()))',
    'root = Button("x", @Call(123))', 'root = Button("x", @Call("x", @Event(false)))']) {
    const result = preflight(code, library)
    assert.equal(result.program, '')
    assert.ok(result.issues.some(i => i.severity === 'error' && i.path.startsWith('/root') && i.code !== 'parse-failed'), code)
  }
})

test('preflight prevents tool calls, synthetic plans, prototype access, scripts and framed messages', () => {
  const base = 'root = Text("x")'
  for (const expr of ['Query("inspect", {})', 'Mutation("run", {})', '@Run(job)', '@OpenUrl("url")',
    '@ToAssistant("hi")', 'Action([@Reset($a), @Set($a, 1)])', '@Action([])',
    '{"__pr\\u006fto__": 1}', '{constructor: {prototype: 1}}', '$x["prototype"]', '$x[$key]',
    '$x.constructor', '$__proto__', '@Filter([], "x.__proto__", "==", 1)', '@Event("row.constructor")',
    '{k: "Comp", name:"Run", args:[]}', '{type:"open_url"}', '{steps: []}', '{typeName:"Button"}',
    '{valueAST: null}', '{__reactive: "assign"}', '{a: 1, a: 2}']) {
    denyBeforeParser(`${base}\nunused = ${expr}`)
  }
  for (const code of [buildMessage({ content: base, end: true }), `${base}\n]]>openui:scripts {"count":0}\n[]`,
    `${base}\n\`\`\`openui-js\ncode\n\`\`\``, `${base}\n<script>alert(1)</script>`]) {
    denyBeforeParser(code, 'forbidden_source')
  }
})

test('preflight counts expanded components and rejects loops without an immutable upper bound', () => {
  const program = (n: number) => `root=Stack(@Each(${rows(n)},a,Text("ok")))`
  assert.equal(accept(program(999)).nodes, 1_000)
  denyBeforeParser(program(1_000), 'node_limit_exceeded')
  denyBeforeParser(`root=Stack(@Each(xs, x, Stack(@Each(xs, y, Text("ok")))))\nxs=${rows(50)}`, 'node_limit_exceeded')
  denyBeforeParser(`root=Stack([${Array(500).fill('pair').join(',')}])\npair=Stack([Text("x")])`, 'node_limit_exceeded')
  for (const source of ['$rows', 'alias', '@Filter($rows,"k","==",1)', '$flag ? [1] : alias', '@Event("rows")', '[$rows]']) {
    denyBeforeParser(`$rows = [1]\nalias = $rows\nroot = Stack(@Each(${source}, x, Text("ok")))`, 'unbounded_each')
  }
  const invalid = 'root = Stack(@Each(@Filter([1], "", "eq", 1), x, Text("ok")))'
  denyBeforeParser(invalid, 'filter_operator')
  assert.match(preflight(invalid, library).issues[0]!.message, /eq.*==/)
})

test('preflight bounds input, syntax depth, references, mapped arguments and string amplification before materialization', () => {
  const base = 'root=Text("ok")\n'
  denyBeforeParser(base + '# ' + '界'.repeat(OPENUI_LIMITS.maxBytes / 2), 'input_limit')
  denyBeforeParser(base + 'x=' + '['.repeat(5000) + ']'.repeat(5000), 'depth_exceeded')
  denyBeforeParser(base + 'x=' + '!'.repeat(5000) + 'true', 'operator_limit')
  denyBeforeParser(base + 'x=y' + '[0]'.repeat(5_000), 'operator_limit')
  denyBeforeParser(base + 'x=true' + '\n'.repeat(10_000) + '? 1 : 0', 'line_limit')
  denyBeforeParser(base + 'a=b\nb={x:[a]}', 'cycle')
  denyBeforeParser(base + '$a=box\nbox=[Text("hi")]', 'invalid_state')
  denyBeforeParser(base + '$a=bind\nbind=($target = @Round(1))', 'invalid_state')
  denyBeforeParser(base + '$a=$b\n$b=$a', 'cycle')
  const aliases = Array.from({ length: OPENUI_LIMITS.maxDepth }, (_, i) => `a${i + 1}=[a${i}]`)
  for (const chain of [aliases, [...aliases].reverse()]) denyBeforeParser(base + ['a0=1', ...chain].join('\n'), 'depth_exceeded')
  denyBeforeParser(base + `xs = @Filter(${rows(500)}, "${'a.'.repeat(1000)}", "==", 1)`, 'string_limit')
  denyBeforeParser(base + '$s=' + '@Round('.repeat(23) + '1' + ')'.repeat(23), 'work_limit')
  denyBeforeParser(base + 's0 = "' + 'a'.repeat(20_000) + '"\n' + Array.from({ length: 8 }, (_, i) => `s${i + 1}=s${i}+s${i}`).join('\n'), 'string_limit')
  denyBeforeParser(base + `$s=@Each(${rows(150)},x,@Each(${rows(150)},y,@Each(${rows(150)},z,1)))`)
})

test('state reads and action targets must be declared even in unreachable expressions', () => {
  for (const expr of ['@Set($missing, 1)', '@Reset($missing)', '@Reset($x, $missing)', '$missing', '$missing = $value', '@Set($value, 1)']) {
    denyBeforeParser(`root = Stack([Text("ok")])\n$x = 1\nunused = false ? ${expr} : null`, 'undeclared_state')
  }
  accept('root = Stack([Button("Reset",@Reset($x))])\n$x = "default"')
})

test('calls require a complete pluginId.actionId even without a live catalog', () => {
  for (const id of ['core:nodes:list', 'core:nodes.', '.list', 'core:nodes.list.extra', 'core:nodes.list ', 'core:nodes.list:more']) {
    denyBeforeParser(`root = Stack([Button("Go", @Call("${id}", {}))])`, 'invalid_action')
  }
})

test('event placeholders survive only as direct action parameters and nested data leaves', () => {
  const program = (input: string) => `root = Stack([SchemaForm({},@Call("test.go",${input}))])\nevent = @Event("value")`
  accept(program('event'))
  accept(program('{items:[{value:event}]}'))
  for (const expr of ['"prefix" + event', 'event.name', 'event[0]', 'event ? 1 : 2', 'false ? event : 1',
    '!event', '@Count([event])', '{key:event}.key', 'event == 1']) {
    denyBeforeParser(program(`{x:${expr}}`), 'invalid_event')
  }
  denyBeforeParser('root = Text(@Event("value"))', 'invalid_event')
  denyBeforeParser('root = Button("OK", @Call("test.go", args))\nargs = other\nother = null', 'invalid_input')
})

test('diagnostic locations follow the offending token through comments, grouping and parser recovery', () => {
  for (const [statement, line, column] of [
    ['root = Stack([\n  Text("ok")\n  Text("bad")\n])', 3, 3],
    ['root = Stack([\n  Text("ok")\n  ])\n  other = Missing()', 4, 11],
    ['root = Stack([\n  Text("ok")\n  ])\n  other = Text(42)', 4, 16],
    ['root = Stack([\n  Text("ok")\n  ])\n  other = Text($missing)', 4, 16],
    ['root = Text("ok")\n // root = Text("duplicate")\n  root = Text("again")', 3, 3],
  ] as const) {
    const issue = preflight(statement, library).issues[0]!
    assert.deepEqual([issue.line, issue.column], [line, column], statement)
    assert.ok(issue.suggestion)
  }
})
