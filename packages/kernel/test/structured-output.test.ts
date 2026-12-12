/**
 * Unit tests for structured-output pure functions: `parseSchemaCandidate` extraction order
 * (fenced json block -> balanced JSON scan -> whole text) and arbitrary valid JSON top-level support.
 * End-to-end behavior (tool self-healing / two-round validation) is covered by `spawn-ask.test.ts`.
 */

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

describe('parseSchemaCandidate', () => {
  it('prefers fenced json block first (multi-line object)', () => {
    const text = 'before text\n```json\n{\n  "answer": "42"\n}\n```\nafter text'
    const result = parseSchemaCandidate(text, objectSchema)
    assert.deepEqual(result, { ok: true, value: { answer: '42' } })
  })

  it('uses balanced scan to extract un-fenced JSON literals (including nested braces inside strings)', () => {
    const text = 'result below {"answer":"a}b{c"} please inspect'
    const result = parseSchemaCandidate(text, objectSchema)
    assert.deepEqual(result, { ok: true, value: { answer: 'a}b{c' } })
  })

  it('supports scalar top-levels (null/number/boolean/string) via whole-text match', () => {
    const scalarSchema = { type: 'number' } as Record<string, unknown>
    assert.deepEqual(parseSchemaCandidate(' 42 ', scalarSchema), { ok: true, value: 42 })
    const nullSchema = { type: 'null' } as Record<string, unknown>
    assert.deepEqual(parseSchemaCandidate('null', nullSchema), { ok: true, value: null })
  })

  it('fails cleanly with original raw text when no candidate matches Schema', () => {
    const text = 'no any JSON'
    const result = parseSchemaCandidate(text, objectSchema)
    assert.deepEqual(result, { ok: false, raw: text })
  })
})

describe('validateJsonSchema', () => {
  it('returns ok/errors validation wrapper for valid and invalid inputs', () => {
    assert.deepEqual(validateJsonSchema({ answer: 'x' }, objectSchema), { ok: true, errors: [] })
    const bad = validateJsonSchema({ answer: 3 }, objectSchema)
    assert.equal(bad.ok, false)
    assert.equal(bad.errors.length, 1)
  })
})

describe('extractAcceptedStructuredOutputFromEntries', () => {
  it('ignores errored and unmatched results, extracting latest schema-valid accepted payload', () => {
    const entries = [
      {
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'c1', name: 'register_structured_output', arguments: { output: { answer: 123 } } },
              { type: 'toolCall', id: 'c2', name: 'register_structured_output', arguments: { output: '{"answer":"first"}' } },
              { type: 'toolCall', id: 'c3', name: 'register_structured_output', arguments: { output: { answer: 'interrupted' } } },
            ],
          },
        ],
      },
      {
        kind: 'pi.tool-result',
        model: [
          { role: 'toolResult', toolCallId: 'c1', toolName: 'register_structured_output', isError: true },
          { role: 'toolResult', toolCallId: 'c2', toolName: 'register_structured_output', isError: false },
          { role: 'toolResult', toolCallId: 'c3', toolName: 'register_structured_output', isError: true },
        ],
      },
    ]
    assert.deepEqual(extractAcceptedStructuredOutputFromEntries(entries, objectSchema), {
      found: true,
      value: { answer: 'first' },
    })
  })

  it('supports valid null top-level and subsequent success overriding prior turn output', () => {
    const nullSchema = { type: 'null' } as Record<string, unknown>
    assert.deepEqual(
      extractAcceptedStructuredOutputFromEntries(
        [
          {
            kind: 'pi.assistant',
            model: [
              {
                role: 'assistant',
                content: [{ type: 'toolCall', id: 'cn', name: 'register_structured_output', arguments: { output: null } }],
              },
            ],
          },
          {
            kind: 'pi.tool-result',
            model: [{ role: 'toolResult', toolCallId: 'cn', toolName: 'register_structured_output', isError: false }],
          },
        ],
        nullSchema,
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
    let rejectBarrier!: (error: Error) => void
    const bothGenerating = new Promise<void>((resolve, reject) => {
      release = resolve
      rejectBarrier = reject
    })
    const barrierTimeout = setTimeout(
      () => rejectBarrier(new Error('both subagents did not enter generation concurrently')),
      30_000,
    )
    const response: FauxResponseFactory = async (context) => {
      if (context.messages.some((message) => message.role === 'toolResult')) {
        return fauxAssistantMessage('committed structured result')
      }
      arrived += 1
      if (arrived === 2) release()
      await bothGenerating
      const tag = JSON.stringify(context.messages).includes('taskAunique') ? 'A' : 'B'
      return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { tag } })], {
        stopReason: 'toolUse',
      })
    }
    kernel.__faux.setResponses(Array.from({ length: 8 }, () => response))
    try {
      const schema = (tag: string) => ({
        type: 'object',
        properties: { tag: { const: tag } },
        required: ['tag'],
        additionalProperties: false,
      })
      const results = await Promise.all([
        kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskAunique', schema: schema('A') }),
        kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskBunique', schema: schema('B') }),
      ])
      assert.deepEqual(results, [{ tag: 'A' }, { tag: 'B' }])
      assert.equal(arrived, 2)
      assert.equal(
        kernel.__faux.state.callCount,
        4,
        'each subagent submits once and wraps up once without cross-conversation interference or repair turns',
      )
    } finally {
      clearTimeout(barrierTimeout)
      release()
    }
  })
})
