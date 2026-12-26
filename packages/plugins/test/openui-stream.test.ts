import assert from 'node:assert/strict'
import { test } from 'vitest'
import { prepareProgram } from '../src/openui/program.js'

function frame(code: string, streaming: boolean) {
  const { ready, issues } = prepareProgram(code, streaming)
  assert.ok(ready, JSON.stringify(issues))
  assert.equal(ready.view.isStreaming, streaming)
  return ready
}

test.each([
  ['truncated number', 'root = Card([title, total])\ntitle = Text("Subtotal")\ntotal = Text(1 + 2', ')', /Subtotal/, /"text":3/],
  ['immutable reference', 'root = Card([summary, later])\n$count = 2\nrate = 5\nsummary = Text($count * rate)\nlater = Text("w', 'est")', /"text":10/, /west/],
  ['object default', 'root = Card([Text($row.name), Text($row.value)])\n$row = {value:9,name:"after"}', '', /"text":"after"/, /"text":9/],
] as const)('%s survives streaming and agrees with a complete frame', (scenario, prefix, tail, earlier, final) => {
  const partial = JSON.stringify(frame(prefix, true).root)
  assert.match(partial, earlier)
  assert.doesNotMatch(partial, /2…|undefined/)
  const preview = frame(prefix + tail, true)
  const complete = frame(prefix + tail, false)
  assert.deepEqual(preview.root, complete.root)
  assert.match(JSON.stringify(complete.root), final)
  if (scenario === 'object default') for (const entry of [preview, complete]) {
    assert.deepEqual(entry.get('row'), { value: 9, name: 'after' })
    assert.match(JSON.stringify(entry.root), earlier)
  }
})
