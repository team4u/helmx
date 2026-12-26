/** Tool presentation metadata schemas, limits, and browser-safe edit result validator. */
import type { JsonSchema } from './plugin-dto.js'
import { s, SCHEMA_PRIMITIVES, type Infer, type Schema } from './schema-builder.js'
import { isPlainObject } from './utils.js'

export const TOOL_PRESENTATION_META_MAX_BYTES = 64 * 1024
export const TOOL_PRESENTATION_META_MAX_DEPTH = 12
export const TOOL_PRESENTATION_META_MAX_NODES = 2_000
export const TOOL_DIFF_MAX_ROWS = 160
export const TOOL_DIFF_MAX_TEXT_CHARS = 32_768
export const TOOL_DIFF_MAX_ROW_CHARS = 4_096

const lineNum = SCHEMA_PRIMITIVES.safePositiveInt
const diffText = s.string({ maxLength: TOOL_DIFF_MAX_ROW_CHARS })
const nonEmpty = SCHEMA_PRIMITIVES.nonEmptyString
const nonNegInt = SCHEMA_PRIMITIVES.safeNonNegativeInt

const contextDiffRowSchema = s.object({ kind: s.literal('context'), oldLine: lineNum, newLine: lineNum, text: diffText })
const removeDiffRowSchema = s.object({ kind: s.literal('remove'), oldLine: lineNum, text: diffText })
const addDiffRowSchema = s.object({ kind: s.literal('add'), newLine: lineNum, text: diffText })

export type ToolDiffRow = Infer<typeof contextDiffRowSchema> | Infer<typeof removeDiffRowSchema> | Infer<typeof addDiffRowSchema>

const toolDiffRowSchema = { oneOf: [contextDiffRowSchema, removeDiffRowSchema, addDiffRowSchema] } as unknown as Schema<ToolDiffRow>

export const TOOL_EDIT_DIFF_SCHEMA = s.object({
  rows: s.array(toolDiffRowSchema, { maxItems: TOOL_DIFF_MAX_ROWS }),
  addedLines: nonNegInt,
  removedLines: nonNegInt,
  firstChangedLine: s.optional(lineNum),
  truncated: s.boolean(),
  lineNumbersKnown: s.optional(s.boolean()),
})

export type ToolEditDiff = Infer<typeof TOOL_EDIT_DIFF_SCHEMA>

/** `replaced: false` marks an explicit noop (byte-identical result; the file was not written). */
export const EDIT_TOOL_RESULT_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  replaced: s.boolean(),
  revision: s.optional(s.string({ minLength: 64, maxLength: 64 })),
  diff: TOOL_EDIT_DIFF_SCHEMA,
  artifactId: s.optional(nonEmpty),
})

export type EditToolResult = Infer<typeof EDIT_TOOL_RESULT_SCHEMA>
export type EditToolResultValidation = { ok: true; value: EditToolResult } | { ok: false; error: string }

interface MiniSchemaNode {
  readonly type?: 'object' | 'array' | 'string' | 'integer' | 'boolean'
  readonly const?: unknown
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly maxItems?: number
  readonly properties?: Readonly<Record<string, MiniSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: MiniSchemaNode
  readonly oneOf?: readonly MiniSchemaNode[]
}

function validateMiniSchemaNode(schema: MiniSchemaNode, value: unknown, path: string): string | null {
  if (Object.hasOwn(schema, 'const')) return value === schema.const ? null : `${path} must equal ${JSON.stringify(schema.const)}`
  if (schema.oneOf !== undefined) {
    let matches = 0
    for (const branch of schema.oneOf) if (validateMiniSchemaNode(branch, value, path) === null) matches += 1
    return matches === 1 ? null : `${path} must match exactly one allowed shape`
  }
  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) return `${path} must be a plain object`
      for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) return `${path} must have required property '${key}'`
      if (schema.additionalProperties === false && schema.properties) {
        for (const key of Object.keys(value)) if (!Object.hasOwn(schema.properties, key)) return `${path} must NOT have additional properties ('${key}')`
      }
      for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
        if (!Object.hasOwn(value, key)) continue
        const err = validateMiniSchemaNode(propSchema, value[key], path === '(root)' ? `/${key}` : `${path}/${key}`)
        if (err !== null) return err
      }
      return null
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path} must be an array`
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} must NOT have more than ${schema.maxItems} items`
      if (schema.items) {
        for (let i = 0; i < value.length; i += 1) {
          const itemPath = `${path}/${i}`
          if (!Object.hasOwn(value, i)) return `${itemPath} must not be a sparse array hole`
          const err = validateMiniSchemaNode(schema.items, value[i], itemPath)
          if (err !== null) return err
        }
      }
      return null
    }
    case 'string':
      if (typeof value !== 'string') return `${path} must be a string`
      if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} must NOT have fewer than ${schema.minLength} characters`
      if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} must NOT have more than ${schema.maxLength} characters`
      return null
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${path} must be an integer`
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`
      return null
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be a boolean`
    default:
      return `${path} has unsupported schema node`
  }
}

export function validateEditToolResult(value: unknown): EditToolResultValidation {
  const error = validateMiniSchemaNode(EDIT_TOOL_RESULT_SCHEMA as unknown as MiniSchemaNode, value, '(root)')
  return error !== null ? { ok: false, error } : { ok: true, value: value as EditToolResult }
}

export const READ_TOOL_TRUNCATION_SCHEMA = s.object({
  truncated: s.boolean(),
  truncatedBy: s.optional(s.enum(['lines', 'bytes'] as const)),
  totalLines: nonNegInt,
  totalBytes: nonNegInt,
  outputLines: nonNegInt,
  outputBytes: nonNegInt,
  lastLinePartial: s.optional(s.boolean()),
  firstLineExceedsLimit: s.optional(s.boolean()),
  maxLines: nonNegInt,
  maxBytes: nonNegInt,
})

export const READ_TOOL_META_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  mimeType: s.optional(nonEmpty),
  imageUnsupportedByModel: s.optional(nonEmpty),
  truncation: s.optional(READ_TOOL_TRUNCATION_SCHEMA),
})

export const WRITE_TOOL_META_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  bytesWritten: nonNegInt,
  artifactId: s.optional(nonEmpty),
})

export const BASH_TOOL_META_SCHEMA = s.object({
  ok: s.boolean(),
  exitCode: s.nullable(s.integer()),
  timedOut: s.boolean(),
  nodeId: s.optional(nonEmpty),
  cwd: s.optional(nonEmpty),
})

export const ARTIFACT_REGISTER_META_SCHEMA = s.object({
  artifactId: nonEmpty,
  path: nonEmpty,
  nodeId: nonEmpty,
  name: nonEmpty,
  size: nonNegInt,
  mimeType: nonEmpty,
})

const artifactReadSliceSchema = s.object({ id: nonEmpty, offset: nonNegInt, nextOffset: s.optional(nonNegInt), bytes: nonNegInt })
const artifactReadSearchSchema = s.object({ id: nonEmpty, query: nonEmpty, matchCount: nonNegInt, truncatedMatches: s.optional(s.boolean()) })

export const ARTIFACT_READ_META_SCHEMA = {
  oneOf: [artifactReadSliceSchema, artifactReadSearchSchema],
} as unknown as Schema<Infer<typeof artifactReadSliceSchema> | Infer<typeof artifactReadSearchSchema>>

export const ASK_USER_TOOL_META_SCHEMA = s.object({
  title: s.string({ minLength: 1, maxLength: 120 }),
  questionCount: s.integer({ minimum: 1, maximum: 4 }),
  outcome: s.enum(['answered', 'cancelled', 'superseded', 'error'] as const),
  items: s.optional(s.array(s.object({
    id: s.string({ minLength: 1, maxLength: 40 }),
    question: s.string({ minLength: 1, maxLength: 300 }),
    answer: s.string({ maxLength: 1000 }),
  }), { maxItems: 4 })),
})

export const KERNEL_TOOL_NAMES = [
  'bash', 'read', 'write', 'edit', 'read_artifact', 'register_artifact', 'run_action', 'ask_user', 'load_skill',
] as const
export type KernelToolName = (typeof KERNEL_TOOL_NAMES)[number]

export const KERNEL_TOOL_PRESENTATION_META_SCHEMAS: Readonly<Record<string, JsonSchema>> = {
  read: READ_TOOL_META_SCHEMA,
  write: WRITE_TOOL_META_SCHEMA,
  edit: EDIT_TOOL_RESULT_SCHEMA,
  bash: BASH_TOOL_META_SCHEMA,
  register_artifact: ARTIFACT_REGISTER_META_SCHEMA,
  read_artifact: ARTIFACT_READ_META_SCHEMA,
  ask_user: ASK_USER_TOOL_META_SCHEMA,
  // The action-specific schema is checked when the projection is made, before this final size and shape guard.
  run_action: s.anyObject(),
}
