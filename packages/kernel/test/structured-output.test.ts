import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import {
  extractAcceptedStructuredOutputFromEntries,
  parseSchemaCandidate,
  validateJsonSchema,
} from '../src/runtime/structured-output.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const objectSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } as Record<string, unknown>

describe('structured-output pure functions', () => {
  it('parseSchemaCandidate, validateJsonSchema, and extractAcceptedStructuredOutputFromEntries', () => {
    assert.deepEqual(parseSchemaCandidate('before\n```json\n{\n  "answer": "42"\n}\n```\nafter', objectSchema), { ok: true, value: { answer: '42' } })
    assert.deepEqual(parseSchemaCandidate('result below {"answer":"a}b{c"} please inspect', objectSchema), { ok: true, value: { answer: 'a}b{c' } })
    assert.deepEqual(parseSchemaCandidate(' 42 ', { type: 'number' }), { ok: true, value: 42 })
    assert.deepEqual(parseSchemaCandidate('null', { type: 'null' }), { ok: true, value: null })
    assert.deepEqual(parseSchemaCandidate('no any JSON', objectSchema), { ok: false, raw: 'no any JSON' })

    assert.deepEqual(validateJsonSchema({ answer: 'x' }, objectSchema), { ok: true, errors: [] })
    const bad = validateJsonSchema({ answer: 3 }, objectSchema)
    assert.ok(!bad.ok && bad.errors.length === 1)

    assert.deepEqual(
      extractAcceptedStructuredOutputFromEntries(
        [
          {
            kind: 'pi.assistant',
            model: [{
              role: 'assistant',
              content: [
                { type: 'toolCall', id: 'c1', name: 'register_structured_output', arguments: { output: { answer: 123 } } },
                { type: 'toolCall', id: 'c2', name: 'register_structured_output', arguments: { output: '{"answer":"first"}' } },
                { type: 'toolCall', id: 'c3', name: 'register_structured_output', arguments: { output: { answer: 'interrupted' } } },
              ],
            }],
          },
          {
            kind: 'pi.tool-result',
            model: [
              { role: 'toolResult', toolCallId: 'c1', toolName: 'register_structured_output', isError: true },
              { role: 'toolResult', toolCallId: 'c2', toolName: 'register_structured_output', isError: false },
              { role: 'toolResult', toolCallId: 'c3', toolName: 'register_structured_output', isError: true },
            ],
          },
        ],
        objectSchema,
      ),
      { found: true, value: { answer: 'first' } },
    )
    assert.deepEqual(
      extractAcceptedStructuredOutputFromEntries(
        [
          { kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'cn', name: 'register_structured_output', arguments: { output: null } }] }] },
          { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'cn', toolName: 'register_structured_output', isError: false }] },
        ],
        { type: 'null' },
      ),
      { found: true, value: null },
    )
    assert.deepEqual(extractAcceptedStructuredOutputFromEntries([], objectSchema), { found: false })
  })
})

describe('concurrent native-spawn structured output', () => {
  it('isolates validation and result slots per conversation', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-structured-concurrent-' })
    let arrived = 0
    let release!: () => void
    let rejectBarrier!: (err: Error) => void
    const bothGenerating = new Promise<void>((res, rej) => { release = res; rejectBarrier = rej })
    const timer = setTimeout(() => rejectBarrier(new Error('concurrent barrier timeout')), 30_000)

    const response: FauxResponseFactory = async (context) => {
      if (context.messages.some((m) => m.role === 'toolResult')) return fauxAssistantMessage('committed')
      if (++arrived === 2) release()
      await bothGenerating
      const tag = JSON.stringify(context.messages).includes('taskAunique') ? 'A' : 'B'
      return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { tag } })], { stopReason: 'toolUse' })
    }
    kernel.__faux.setResponses(Array.from({ length: 8 }, () => response))
    try {
      const schema = (tag: string) => ({ type: 'object', properties: { tag: { const: tag } }, required: ['tag'], additionalProperties: false })
      const results = await Promise.all([
        kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskAunique', schema: schema('A') }),
        kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskBunique', schema: schema('B') }),
      ])
      assert.deepEqual(results, [{ tag: 'A' }, { tag: 'B' }])
      assert.equal(arrived, 2)
      assert.equal(kernel.__faux.state.callCount, 4)
    } finally {
      clearTimeout(timer)
      release()
    }
  })
})
