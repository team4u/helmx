/**
 * Server-only TypeBox schemas for `ctx.action(...)` registration-time shape validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { Type } from 'typebox'
import { TB } from './typebox-primitives.js'

export const ACTION_SPEC_SCHEMAS = Object.freeze({
  cliCommand: Type.Array(TB.nonEmpty, { minItems: 1 }),
  exposeAsToolObject: TB.strictObj({
    name: Type.Optional(Type.String()),
    description: Type.Optional(TB.nonWhitespace),
    replay: Type.Optional(Type.Enum(['safe', 'unsafe'] as const)),
    formatOutput: Type.Optional(Type.Unknown()),
  }),
  visibility: Type.Enum(['public', 'ui', 'internal'] as const),
})
