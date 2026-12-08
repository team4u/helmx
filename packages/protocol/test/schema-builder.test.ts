import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { s, SCHEMA_PRIMITIVES, type Infer } from '../src/browser.js'
import {
  assertSchemaCompilable,
  checkSchema,
  compileValidator,
  findIssueByPathPrefix,
  formatValidationIssues,
  HelmxError,
  parseOrThrow,
} from '../src/index.js'

describe('s.* zero-dep pure-TS JSON Schema builder & Infer<S>', () => {
  test('emits pure symbol-free standard JSON Schema objects with accurate required arrays', () => {
    const UserInput = s.object({
      id: SCHEMA_PRIMITIVES.idString,
      name: s.string({ minLength: 1, maxLength: 80, description: 'Display name' }),
      role: s.enum(['admin', 'member'] as const, { description: 'Role' }),
      retries: s.optional(s.integer({ minimum: 0, maximum: 5 })),
      tags: s.optional(s.array(s.string({ minLength: 1 }))),
      exitCode: s.optional(s.nullable(s.integer())),
      meta: s.optional(s.record(s.string())),
    })

    type ExpectedUser = {
      id: string
      name: string
      role: 'admin' | 'member'
      retries?: number
      tags?: string[]
      exitCode?: number | null
      meta?: Record<string, string>
    }
    type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
    const _exact: AssertExact<Infer<typeof UserInput>, ExpectedUser> = true
    assert.equal(_exact, true)

    assert.deepEqual(UserInput, {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
        name: { type: 'string', minLength: 1, maxLength: 80, description: 'Display name' },
        role: { type: 'string', enum: ['admin', 'member'], description: 'Role' },
        retries: { type: 'integer', minimum: 0, maximum: 5 },
        tags: { type: 'array', items: { type: 'string', minLength: 1 } },
        exitCode: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        meta: { type: 'object', additionalProperties: { type: 'string' } },
      },
      required: ['id', 'name', 'role'],
      additionalProperties: false,
    })
    assert.equal(Object.getOwnPropertySymbols(UserInput).length, 0)
    assertSchemaCompilable(UserInput)
  })

  test('s.extend merges properties and required keys while preserving strictness', () => {
    const Base = s.object({ id: s.string({ minLength: 1 }), note: s.optional(s.string()) })
    const Extended = s.extend(Base, { force: s.optional(s.boolean()), count: s.integer({ minimum: 1 }) })

    assert.deepEqual(Extended.required, ['id', 'count'])
    assert.equal(Extended.additionalProperties, false)
    assert.equal(checkSchema(Extended, { id: 'a', count: 2 }), true)
    assert.equal(checkSchema(Extended, { id: 'a', count: 2, extra: 1 }), false)
  })

  test('compileValidator, findIssueByPathPrefix, formatValidationIssues, and parseOrThrow work end-to-end', () => {
    const Payload = s.object({
      target: s.string({ minLength: 1 }),
      limit: s.optional(s.integer({ minimum: 1, maximum: 50 })),
    })
    const validator = compileValidator(Payload)
    assert.equal(validator, compileValidator(Payload), 'WeakMap cache returns identical compiled validator')

    const ok = parseOrThrow(Payload, { target: 'main', limit: 10 }, 'payload')
    assert.deepEqual(ok, { target: 'main', limit: 10 })

    const errs = validator.errors({ target: '', limit: 99 })
    assert.equal(findIssueByPathPrefix(errs, ['/limit', '/target'])?.instancePath, '/limit')
    assert.match(formatValidationIssues(errs), /\/target|\/limit/)

    assert.throws(
      () => validator.parse({ target: '' }, 'invalid payload', 'custom_code', 422),
      (err: unknown) => err instanceof HelmxError && err.code === 'custom_code' && err.status === 422,
    )
  })
})
