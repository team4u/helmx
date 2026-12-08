/**
 * Unknown-field diagnostics of `assertBodySchema` (`shared/request-validation.ts`).
 *
 * TypeBox reports unknown keys on an `additionalProperties` issue whose `params.additionalProperties`
 * is a string array; the boundary appends those field names to the message while keeping the
 * `400 validation_error` contract and the `details.errors` issue list. Route-level status/code
 * parity for every HTTP body is covered by hub-http `http-body-schema.test.ts`.
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import { REQUEST_SCHEMAS } from '@helmx/protocol'
import {
  assertBodySchema,
  parseConversationForkBody,
  parseInputBody,
  ValidationError,
} from '../src/shared/request-validation.js'

interface TypeBoxIssue {
  keyword?: string
  instancePath?: string
  params?: { additionalProperties?: unknown }
}

function capture(fn: () => unknown): ValidationError {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof ValidationError, `expected ValidationError, got ${String(error)}`)
    return error
  }
  throw new Error('expected a ValidationError to be thrown')
}

describe('assertBodySchema unknown-field diagnostics', () => {
  it('single unknown field: message names the field and the error contract stays intact', () => {
    const error = capture(() =>
      assertBodySchema(REQUEST_SCHEMAS.conversationFork, { entryId: 1, rogue: true }, 'fork body'),
    )
    assert.ok(error.status === 400 && error.code === 'validation_error')
    assert.match(error.message, /^fork body: /)
    assert.ok(error.message.endsWith(' (unsupported field(s): rogue)'), error.message)

    const issues = (error.details as { errors: TypeBoxIssue[] }).errors
    assert.ok(Array.isArray(issues), 'details.errors must stay an array')
    assert.ok(
      issues.some((issue) => issue.keyword === 'additionalProperties'),
      'details.errors must keep the additionalProperties issue',
    )
  })

  it('root and nested unknown fields are merged in issue order and deduplicated', () => {
    const error = capture(() =>
      parseInputBody({
        text: 'hi',
        rogueRoot: 1,
        references: [
          { provider: 'core:workspace', id: 'a.ts', label: 'a.ts', rogueNested: 2 },
          { provider: 'core:workspace', id: 'b.ts', label: 'b.ts', rogueNested: 3 },
        ],
      }),
    )
    assert.ok(
      error.message.endsWith(' (unsupported field(s): rogueRoot, rogueNested)'),
      error.message,
    )
  })

  it('no suffix for unrelated failures; valid bodies still pass through', () => {
    const error = capture(() => parseConversationForkBody({ entryId: 0 }))
    assert.match(error.message, /\/entryId must be >= 1/)
    assert.doesNotMatch(error.message, /unsupported field/)
    assert.deepEqual(parseConversationForkBody({ entryId: 5, title: 'ok' }), { entryId: 5, title: 'ok' })
    assert.deepEqual(parseConversationForkBody({}), {})
  })
})
