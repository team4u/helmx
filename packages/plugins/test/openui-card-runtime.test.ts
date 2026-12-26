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
  const button = h.button('First')
  await dom.actClick(button)
  assert.ok(button.disabled)
  await dom.actClick(button)
  await h.click('Second')
  assert.deepEqual(
    h.calls.map(c => c.actionId),
    ['one', 'two'],
  )
  await dom.actRender(() => first.resolve('stale'))
  assert.match(h.text, /newest/)
  assert.doesNotMatch(h.text, /stale/)
  assert.ok(!button.disabled)
  await h.render('root = Card([Text("another")])')
  await h.render(program)
  assert.match(h.text, /initial/)
  assert.equal(h.calls.length, 2)
})

test('manual refresh shares the ordering gate with buttons and carries the read-only intent', async t => {
  const refresh = deferred<string>()
  const h = await mount(t, program, { invoke: async (_, id) => (id === 'read' ? refresh.promise : 'updated') })
  await dom.actEvent(mustQuery(h.container, '.openui-more'), new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  await dom.actClick(queryByText(document, /Refresh/, '[role="menuitem"]'))
  await h.click('Second')
  await dom.actRender(() => refresh.resolve('stale'))
  assert.deepEqual(
    h.calls.map(c => c.intent),
    ['query', undefined],
  )
  assert.match(h.text, /updated/)
  assert.doesNotMatch(h.text, /stale/)
})

test('a pending action is confined to its card after a code change', async t => {
  const first = deferred<unknown>()
  const h = await mount(t, program, { invoke: async () => first.promise })
  await h.click('First')
  await h.render('root = Card([Text("Another card")])')
  await dom.actRender(() => first.reject(new Error('detached')))
  assert.match(h.text, /Another card/)
  assert.doesNotMatch(h.text, /detached/)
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
  await h.click('First')
  assert.match(h.text, /10000/)
  assert.match(h.text, /initial/)
})

test('Set, Reset, reactive arithmetic and message delivery use the current store', async t => {
  const h = await mount(
    t,
    `root = Card([Text($count), Button("Next", @Set($count, $count+1)), Button("Reset", @Reset($count)), Button("Ask", @Send("take " + $count,"current","followUp"))])
$count = 1`,
  )
  await h.click('Next')
  await h.click('Ask')
  await h.click('Reset')
  await h.click('Ask')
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
  await h.click('Start')
  await toggle()
  await toggle()
  assert.ok(h.button('Start').disabled)
  await h.click('Start')
  assert.equal(h.calls.length, 1)
  await h.render(source, false)
  await dom.actRender(() => job.resolve('finished'))
  await h.render(source)
  assert.match(h.text, /finished/)
  assert.ok(!h.button('Start').disabled)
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
  const { click } = h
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
  assert.match(h.text, /current=newer/)
})

test('regeneration sends only the reviewed original source and static diagnostics to this conversation', async t => {
  const source = 'root = Card([NotAvailable("test")])'
  const h = await mount(t, source)
  assert.ok(!h.container.querySelector('pre'))
  await h.click('Technical details')
  const diagnostic = mustQuery(h.container, 'pre').textContent
  assert.match(diagnostic, /unknown-component.*\/root.*NotAvailable/)
  await h.click('Request regeneration')
  const dialog = mustQuery(document, '[role="dialog"]')
  const preview = mustQuery(dialog, 'pre').textContent
  assert.ok(preview.includes(source) && preview.includes(diagnostic))
  assert.deepEqual(h.sends, [])
  const send = buttonByText(dialog, 'Send request')
  await dom.actRender(() => { send.click(); send.click() })
  assert.deepEqual(h.sends, [{ conversationId: 19, whenBusy: 'followUp', text: preview }])
  assert.ok(!document.querySelector('[role="dialog"]'))
  await h.render('root = Card([NotAvailable("Bearer abcdefghijklmnop")])')
  assert.doesNotMatch(h.text, /Request regeneration/)
  assert.equal(h.sends.length, 1)
})

test('refresh and action failures report the failed literal ID without sending remote errors or state', async t => {
  const h = await mount(t, program, { invoke: async (_, id) => {
    if (id === 'two') return 'runtime-value'
    throw Object.assign(new Error('remote response includes runtime-value'), { code: 'unknown_action' })
  } })
  await h.click('Second')
  assert.match(h.text, /runtime-value/)
  await h.click('First')
  assert.deepEqual(h.sends, [])
  const send = async (expected: string) => {
    await h.click('Request regeneration')
    const dialog = mustQuery(document, '[role="dialog"]')
    const preview = mustQuery(dialog, 'pre').textContent
    assert.ok(preview.includes(expected) && preview.includes(program))
    assert.doesNotMatch(preview, /remote response|runtime-value/)
    await dom.actClick(buttonByText(dialog, 'Send request'))
    assert.equal(h.sends.at(-1)?.text, preview)
  }
  await send('@Call test:jobs.one · unknown_action')
  await dom.actEvent(mustQuery(h.container, '.openui-more'), new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  await dom.actClick(queryByText(document, /Refresh/, '[role="menuitem"]'))
  assert.match(h.text, /Refresh failed/)
  assert.equal(h.sends.length, 1)
  await send('@Refresh test:jobs.read · unknown_action')
  assert.equal(h.sends.length, 2)
})

test('dynamic schema errors can request correction without leaking the value returned by an action', async t => {
  const code = `root = Card([Text($value), Button("Load", @Call("test:jobs.read", {}, "value"))])
$value = "initial"`
  const h = await mount(t, code, { invoke: async () => ({ private: 'runtime-value' }) })
  await h.click('Load')
  assert.ok(!h.container.querySelector('pre'))
  await h.click('Request regeneration')
  await dom.actClick(buttonByText(document, 'Send request'))
  assert.match(h.sends[0]!.text, /render_error/)
  assert.ok(h.sends[0]!.text.includes(code))
  assert.doesNotMatch(h.sends[0]!.text, /runtime-value|private/)
})

test('catalog readiness, revocation and restoration update the mounted card without running an action', async t => {
  let ready = false
  let enabled = false
  let report = () => {}
  const code = `root = Card([TextInput("Draft", $value), Button("Run", @Call("test:jobs.read", {}))])
$value = "start"`
  const h = await mount(t, code, { host: {
    isActionCatalogReady: () => ready,
    subscribeActionCatalog: listener => { report = listener; return () => {} },
    getActionManifest: () => enabled ? { pluginId: 'test:jobs', id: 'read', description: 'Read', readOnly: true, inputSchema: {}, outputSchema: {} } : undefined,
  } })
  assert.ok(h.container.querySelector('[aria-busy="true"]') && !h.container.querySelector('input'))
  ready = true
  enabled = true
  await dom.actRender(report)
  const input = mustQuery<HTMLInputElement>(h.container, 'input')
  await dom.actType(input, 'kept')
  await dom.actRender(report)
  assert.equal(mustQuery<HTMLInputElement>(h.container, 'input').value, 'kept')
  enabled = false
  await dom.actRender(report)
  assert.ok(!h.container.querySelector('input'))
  assert.match(h.text, /unavailable or invalid action/)
  enabled = true
  await dom.actRender(report)
  assert.ok(h.container.querySelector('input'))
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.sends, [])
})
