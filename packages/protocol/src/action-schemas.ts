/**
 * Server-only JSON schemas for `ctx.action(...)` registration-time shape validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { s } from './schema-builder.js'
import { field } from './wire.js'

export const ACTION_SPEC_SCHEMAS = Object.freeze({
  cliCommand: s.array(field.nonEmpty, { minItems: 1 }),
  exposeAsToolObject: s.object({
    name: s.optional(s.string()),
    description: s.optional(field.nonWhitespace),
    replay: s.optional(field.choice(['safe', 'unsafe'] as const)),
    formatOutput: s.optional(s.unknown()),
  }),
  visibility: field.choice(['public', 'ui', 'internal'] as const),
})
