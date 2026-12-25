import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { buttonByText, mustQuery, queryByText } from '@helmx/test-kit/dom'
import { measureData } from '../src/openui/state-data.js'
import { setupOpenUiFixtures } from './helpers/openui-fixtures.js'

const { mount, dom } = await setupOpenUiFixtures()
const program = `root = Card([a,b,Text($result)], "Status", @Refresh("test:jobs.read", {}, "result"))
$result = "initial"
a = Button("First", @Call("test:jobs.one", {}, "result"))
b = Button("Second", @Call("test:jobs.two", {}, "result"))`

test('the same button is locked and a stale reply never overwrites a newer result', async t => {
  const first = deferred<string>()
  const h = await mount(t, program, { invoke: async (_, id) => (id === 'one' ? first.promise : 'newest') })
  assert.equal(h.calls.length, 0)
  const button = buttonByText(h.container, 'First')
  await dom.actClick(button)
  assert.ok(button.disabled)
  await dom.actClick(button)
  await dom.actClick(buttonByText(h.container, 'Second'))
  assert.deepEqual(
    h.calls.map(c => c.actionId),
    ['one', 'two'],
  )
  await dom.actRender(() => first.resolve('stale'))
  assert.match(h.container.textContent, /newest/)
  assert.doesNotMatch(h.container.textContent, /stale/)
  assert.ok(!button.disabled)
  await h.render('root = Card([Text("another")])')
  await h.render(program)
  assert.match(h.container.textContent, /initial/)
  assert.equal(h.calls.length, 2)
})

test('manual refresh shares the ordering gate with buttons and carries the read-only intent', async t => {
  const refresh = deferred<string>()
  const h = await mount(t, program, { invoke: async (_, id) => (id === 'read' ? refresh.promise : 'updated') })
  await dom.actEvent(mustQuery(h.container, '.openui-more'), new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  await dom.actClick(queryByText(document, /Refresh/, '[role="menuitem"]'))
  await dom.actClick(buttonByText(h.container, 'Second'))
  await dom.actRender(() => refresh.resolve('stale'))
  assert.deepEqual(
    h.calls.map(c => c.intent),
    ['query', undefined],
  )
  assert.match(h.container.textContent, /updated/)
  assert.doesNotMatch(h.container.textContent, /stale/)
})

test('a pending action is confined to its card after a code change', async t => {
  const first = deferred<unknown>()
  const h = await mount(t, program, { invoke: async () => first.promise })
  await dom.actClick(buttonByText(h.container, 'First'))
  await h.render('root = Card([Text("Another card")])')
  await dom.actRender(() => first.reject(new Error('detached')))
  assert.match(h.container.textContent, /Another card/)
  assert.doesNotMatch(h.container.textContent, /detached/)
  assert.deepEqual(h.notices, [])
})

test('host output is bounded and cannot inject renderer internals', async t => {
  for (const value of [
    Array(10001).fill(0),
    NaN,
    () => 0,
    { nested: { ['__proto__']: 1 } },
    { __reactive: 'assign' },
    { steps: [] },
    'x'.repeat(2_000_001),
  ])
    assert.throws(() => measureData(value))
  const h = await mount(t, program, { invoke: async () => Array(10001).fill(0) })
  await dom.actClick(buttonByText(h.container, 'First'))
  assert.match(h.container.textContent, /10000/)
  assert.match(h.container.textContent, /initial/)
})

test('Set, Reset, reactive arithmetic and message delivery use the current store', async t => {
  const h = await mount(
    t,
    `root = Card([Text($count), Button("Next", @Set($count, $count+1)), Button("Reset", @Reset($count)), Button("Ask", @Send("take " + $count,"current","followUp"))])
$count = 1`,
  )
  await dom.actClick(buttonByText(h.container, 'Next'))
  await dom.actClick(buttonByText(h.container, 'Ask'))
  await dom.actClick(buttonByText(h.container, 'Reset'))
  await dom.actClick(buttonByText(h.container, 'Ask'))
  assert.deepEqual(h.sends, [
    { text: 'take 2', conversationId: 19, whenBusy: 'followUp' },
    { text: 'take 1', conversationId: 19, whenBusy: 'followUp' },
  ])
  assert.equal(h.calls.length, 0)
})

test('a collapsed branch and a hidden conversation keep the same pending request until settlement', async t => {
  const job = deferred<string>()
  const source = `root = Card([Switch("Show", $visible), $visible ? run : null, Text($status)])
$visible = true
$status = "idle"
run = Button("Start", @Call("test:jobs.start", {}, "status"))`
  const h = await mount(t, source, { invoke: async () => job.promise })
  const toggle = () => dom.actClick(mustQuery(h.container, '[role="switch"]'))
  await dom.actClick(buttonByText(h.container, 'Start'))
  await toggle()
  await toggle()
  assert.ok(buttonByText(h.container, 'Start').disabled)
  await dom.actClick(buttonByText(h.container, 'Start'))
  assert.equal(h.calls.length, 1)
  await h.render(source, false)
  await dom.actRender(() => job.resolve('finished'))
  await h.render(source)
  assert.match(h.container.textContent, /finished/)
  assert.ok(!buttonByText(h.container, 'Start').disabled)
})

test('a stale rejection cannot roll back a newer edit or pin a value copied from a response', async t => {
  const states: unknown[] = []
  const requests = [deferred<string>(), deferred<string>()]
  let next = 0
  const h = await mount(
    t,
    `root = Card([load, copy, field, newer, Text("current=" + $name)])
$name = "initial"
$result = ""
load = Button("Load", @Call("test:jobs.get", {}, "result"))
copy = Button("Copy", @Set($name, $result))
field = TextInput("Name", $name, @Call("test:jobs.save", {name:@Event("value")}))
newer = Button("Newer", @Set($name, "newer"))`,
    {
      onStateChange: s => states.push(s),
      invoke: async (_, id) => (id === 'get' ? 'derived-result' : requests[next++]!.promise),
    },
  )
  const click = (label: string) => dom.actClick(buttonByText(h.container, label))
  await click('Load')
  await click('Copy')
  const input = mustQuery<HTMLInputElement>(h.container, 'input')
  assert.equal(input.value, 'derived-result')
  await dom.actType(input, 'pending')
  await click('Submit')
  await dom.actRender(() => requests[0]!.reject(new Error('failed')))
  assert.doesNotMatch(JSON.stringify(states), /derived-result/)
  assert.equal(input.value, 'derived-result')
  await dom.actType(input, 'pending')
  await click('Submit')
  await click('Newer')
  await dom.actRender(() => requests[1]!.reject(new Error('late')))
  assert.match(h.container.textContent, /current=newer/)
})
