/**
 * Server-only TypeBox schemas for `ctx.action(...)` registration-time shape validation.
 * Exported ONLY from `@helmx/protocol` (never `@helmx/protocol/browser`).
 */
import { Type } from 'typebox'

const NonEmptyString = Type.String({ minLength: 1 })
const NonWhitespaceString = Type.String({ pattern: /\S/.source })

const CliCommandSchema = Type.Array(NonEmptyString, { minItems: 1 })

const CliPositionalItemSchema = Type.Object(
  {
    field: NonEmptyString,
    required: Type.Optional(Type.Boolean()),
    readFileInto: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
)

const CliDefaultCwdSchema = Type.Object(
  {
    field: NonEmptyString,
    nodeIdField: Type.Optional(NonEmptyString),
    unlessFields: Type.Optional(Type.Array(NonEmptyString, { minItems: 1 })),
  },
  { additionalProperties: false },
)

const CliResultExtractSchema = Type.Object(
  {
    path: Type.Array(NonEmptyString, { minItems: 1 }),
    requiresFlag: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
)

const ExposeAsToolObjectSchema = Type.Object(
  {
    name: Type.Optional(Type.String()),
    description: Type.Optional(NonWhitespaceString),
    replay: Type.Optional(Type.Enum(['safe', 'unsafe'] as const)),
    formatOutput: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
)

const ActionVisibilitySchema = Type.Enum(['public', 'ui', 'internal'] as const)

export const ACTION_SPEC_SCHEMAS = Object.freeze({
  cliCommand: CliCommandSchema,
  cliPositionalItem: CliPositionalItemSchema,
  cliDefaultCwd: CliDefaultCwdSchema,
  cliResultExtract: CliResultExtractSchema,
  exposeAsToolObject: ExposeAsToolObjectSchema,
  visibility: ActionVisibilitySchema,
})
