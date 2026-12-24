import assert from 'node:assert/strict'
import { test } from 'vitest'
import { streamTerminalPreview } from '../src/terminal/preview-stream.js'

test('terminal preview sends the initial tail and coalesces output changes until disconnect', async () => {
  const abort = new AbortController()
  let tail = 'prompt>'
  let reads = 0
  let detached = false
  let notify!: () => void
  const response = streamTerminalPreview({
    read: async () => { reads++; return tail },
    subscribe(changed) { notify = changed; return () => { detached = true } },
  }, abort.signal)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const readText = async () => JSON.parse(decoder.decode((await reader.read()).value))
  assert.deepEqual(await readText(), { text: 'prompt>' })
  tail = 'first output'
  notify()
  tail = 'first output\nsecond output'
  notify()
  assert.deepEqual(await readText(), { text: 'first output\nsecond output' })
  assert.equal(reads, 2)
  abort.abort()
  assert.equal((await reader.read()).done, true)
  assert.equal(detached, true)
})
