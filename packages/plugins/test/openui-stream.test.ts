import assert from 'node:assert/strict'
import { test } from 'vitest'
import { prepareProgram } from '../src/openui/program.js'

const preview = (code: string) => prepareProgram(code, true)
test('complete earlier children survive a truncated number and the expression recovers', () => {
  const prefix = 'root = Card([title, total])\ntitle = Text("Subtotal")\ntotal = Text(1 + 2'
  const first = preview(prefix)
  assert.ok(first.ready, JSON.stringify(first.issues))
  assert.match(JSON.stringify(first.ready.root), /Subtotal/)
  assert.doesNotMatch(JSON.stringify(first.ready.root), /2…/)
  for (const frame of [preview(prefix + ')'), prepareProgram(prefix + ')')]) {
    assert.ok(frame.ready, JSON.stringify(frame.issues))
    assert.match(JSON.stringify(frame.ready.root), /"text":3/)
  }
})

test('the preview uses declared defaults and immutable references before the fence closes', () => {
  const frame = preview('root = Card([summary, later])\n$count = 2\nrate = 5\nsummary = Text($count * rate)\nlater = Text("w')
  assert.ok(frame.ready, JSON.stringify(frame.issues))
  assert.equal(frame.ready.view.isStreaming, true)
  assert.match(JSON.stringify(frame.ready.root), /"text":10/)
})

test('streaming and final frames unwrap exactly one field around object defaults', () => {
  const source = `root = Card([Text($row.name), Text($row.value)])
$row = {value:9,name:"after"}`
  for (const frame of [preview(source), prepareProgram(source)]) {
    assert.ok(frame.ready, JSON.stringify(frame.issues))
    assert.deepEqual(frame.ready.get('row'), { value: 9, name: 'after' })
    assert.match(JSON.stringify(frame.ready.root), /"text":"after"/)
    assert.match(JSON.stringify(frame.ready.root), /"text":9/)
  }
})
