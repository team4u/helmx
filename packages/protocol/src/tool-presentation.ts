import type { JsonSchema } from './plugin-dto.js'
import { s, SCHEMA_PRIMITIVES, type Infer, type Schema } from './schema-builder.js'
import { isPlainObject } from './utils.js'

/** Hard UTF-8 JSON byte cap for persisted tool `presentationMeta` (`pi.tool-result.model[0].details`). */
export const TOOL_PRESENTATION_META_MAX_BYTES = 64 * 1024
/** Hard container nesting depth cap for persisted tool `presentationMeta` (root object = depth 1). */
export const TOOL_PRESENTATION_META_MAX_DEPTH = 12
/** Hard total visited JSON node cap for persisted tool `presentationMeta` (root + every value/element). */
export const TOOL_PRESENTATION_META_MAX_NODES = 2_000

export const TOOL_DIFF_MAX_ROWS = 160
export const TOOL_DIFF_MAX_TEXT_CHARS = 32_768
export const TOOL_DIFF_MAX_ROW_CHARS = 4_096

const lineNumber = SCHEMA_PRIMITIVES.safePositiveInt
const diffRowText = s.string({ maxLength: TOOL_DIFF_MAX_ROW_CHARS })
const nonEmpty = SCHEMA_PRIMITIVES.nonEmptyString
const nonNegativeInt = SCHEMA_PRIMITIVES.safeNonNegativeInt

const contextDiffRowSchema = s.object({
  kind: s.literal('context'),
  oldLine: lineNumber,
  newLine: lineNumber,
  text: diffRowText,
})

const removeDiffRowSchema = s.object({
  kind: s.literal('remove'),
  oldLine: lineNumber,
  text: diffRowText,
})

const addDiffRowSchema = s.object({
  kind: s.literal('add'),
  newLine: lineNumber,
  text: diffRowText,
})

/** Actual execution result of the built-in edit tool; presentation only consumes diffs corresponding to the written file. */
export type ToolDiffRow =
  | Infer<typeof contextDiffRowSchema>
  | Infer<typeof removeDiffRowSchema>
  | Infer<typeof addDiffRowSchema>

const toolDiffRowSchema = {
  oneOf: [contextDiffRowSchema, removeDiffRowSchema, addDiffRowSchema],
} as unknown as Schema<ToolDiffRow>

const toolEditDiffSchema = s.object({
  rows: s.array(toolDiffRowSchema, { maxItems: TOOL_DIFF_MAX_ROWS }),
  addedLines: nonNegativeInt,
  removedLines: nonNegativeInt,
  firstChangedLine: s.optional(lineNumber),
  truncated: s.boolean(),
  lineNumbersKnown: s.optional(s.boolean()),
})

export type ToolEditDiff = Infer<typeof toolEditDiffSchema>

/**
 * SDK output and the Web presentation entry share the same schema, rejecting forged line numbers and invalid data.
 * Built with pure-TS `s.*` (never TypeBox) so `@helmx/protocol/browser` validates directly against it.
 */
export const EDIT_TOOL_RESULT_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  replaced: s.literal(true),
  diff: toolEditDiffSchema,
  artifactId: s.optional(nonEmpty),
})

export type EditToolResult = Infer<typeof EDIT_TOOL_RESULT_SCHEMA>

export type EditToolResultValidation =
  | { ok: true; value: EditToolResult }
  | { ok: false; error: string }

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
  if (Object.hasOwn(schema, 'const')) {
    return value === schema.const ? null : `${path} must equal ${JSON.stringify(schema.const)}`
  }
  if (schema.oneOf !== undefined) {
    let matches = 0
    for (const branch of schema.oneOf) {
      if (validateMiniSchemaNode(branch, value, path) === null) {
        matches += 1
      }
    }
    return matches === 1 ? null : `${path} must match exactly one allowed shape`
  }
  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) return `${path} must be a plain object`
      if (schema.required !== undefined) {
        for (const key of schema.required) {
          if (!Object.hasOwn(value, key)) return `${path} must have required property '${key}'`
        }
      }
      if (schema.additionalProperties === false && schema.properties !== undefined) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(schema.properties, key)) {
            return `${path} must NOT have additional properties ('${key}')`
          }
        }
      }
      if (schema.properties !== undefined) {
        for (const [key, propSchema] of Object.entries(schema.properties)) {
          if (!Object.hasOwn(value, key)) continue
          const err = validateMiniSchemaNode(propSchema, value[key], path === '(root)' ? `/${key}` : `${path}/${key}`)
          if (err !== null) return err
        }
      }
      return null
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path} must be an array`
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        return `${path} must NOT have more than ${schema.maxItems} items`
      }
      if (schema.items !== undefined) {
        for (let i = 0; i < value.length; i += 1) {
          const itemPath = `${path}/${i}`
          if (!Object.hasOwn(value, i)) return `${itemPath} must not be a sparse array hole`
          const err = validateMiniSchemaNode(schema.items, value[i], itemPath)
          if (err !== null) return err
        }
      }
      return null
    }
    case 'string': {
      if (typeof value !== 'string') return `${path} must be a string`
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        return `${path} must NOT have fewer than ${schema.minLength} characters`
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        return `${path} must NOT have more than ${schema.maxLength} characters`
      }
      return null
    }
    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${path} must be an integer`
      if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`
      if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`
      return null
    }
    case 'boolean':
      return typeof value === 'boolean' ? null : `${path} must be a boolean`
    default:
      return `${path} has unsupported schema node`
  }
}

/**
 * Dependency-free structural validator executing directly against {@link EDIT_TOOL_RESULT_SCHEMA}
 * for browser consumers (`@helmx/protocol/browser`) without pulling TypeBox into eager web bundles.
 */
export function validateEditToolResult(value: unknown): EditToolResultValidation {
  const error = validateMiniSchemaNode(EDIT_TOOL_RESULT_SCHEMA as unknown as MiniSchemaNode, value, '(root)')
  if (error !== null) return { ok: false, error }
  return { ok: true, value: value as EditToolResult }
}

/** Truncation telemetry schema emitted by paginated `read` when file output hits line or byte bounds. */
export const READ_TOOL_TRUNCATION_SCHEMA = s.object({
  truncated: s.boolean(),
  truncatedBy: s.optional(s.enum(['lines', 'bytes'] as const)),
  totalLines: nonNegativeInt,
  totalBytes: nonNegativeInt,
  outputLines: nonNegativeInt,
  outputBytes: nonNegativeInt,
  lastLinePartial: s.optional(s.boolean()),
  firstLineExceedsLimit: s.optional(s.boolean()),
  maxLines: nonNegativeInt,
  maxBytes: nonNegativeInt,
})

/** Presentation metadata schema for built-in `read` tool (omits full file content already in model output). */
export const READ_TOOL_META_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  mimeType: s.optional(nonEmpty),
  imageUnsupportedByModel: s.optional(nonEmpty),
  truncation: s.optional(READ_TOOL_TRUNCATION_SCHEMA),
})

/** Presentation metadata schema for built-in `write` tool. */
export const WRITE_TOOL_META_SCHEMA = s.object({
  path: nonEmpty,
  nodeId: nonEmpty,
  bytesWritten: nonNegativeInt,
  artifactId: s.optional(nonEmpty),
})

/** Presentation metadata schema for built-in `bash` tool (omits stdout/stderr already in model output). */
export const BASH_TOOL_META_SCHEMA = s.object({
  ok: s.boolean(),
  exitCode: s.nullable(s.integer()),
  timedOut: s.boolean(),
  nodeId: s.optional(nonEmpty),
  cwd: s.optional(nonEmpty),
})

/** Presentation metadata schema for built-in `register_artifact` tool. */
export const ARTIFACT_REGISTER_META_SCHEMA = s.object({
  artifactId: nonEmpty,
  path: nonEmpty,
  nodeId: nonEmpty,
  name: nonEmpty,
  size: nonNegativeInt,
  mimeType: nonEmpty,
})

const artifactReadSliceSchema = s.object({
  id: nonEmpty,
  offset: nonNegativeInt,
  nextOffset: s.optional(nonNegativeInt),
  bytes: nonNegativeInt,
})

const artifactReadSearchSchema = s.object({
  id: nonEmpty,
  query: nonEmpty,
  matchCount: nonNegativeInt,
  truncatedMatches: s.optional(s.boolean()),
})

/** Presentation metadata schema for built-in `read_artifact` tool (pagination slice or bounded literal search summary). */
export const ARTIFACT_READ_META_SCHEMA = {
  oneOf: [artifactReadSliceSchema, artifactReadSearchSchema],
} as unknown as Schema<Infer<typeof artifactReadSliceSchema> | Infer<typeof artifactReadSearchSchema>>

/** Presentation metadata schema for built-in `ask_user` tool (summary of posed questions and human answers). */
export const ASK_USER_TOOL_META_SCHEMA = s.object({
  title: s.string({ minLength: 1, maxLength: 120 }),
  questionCount: s.integer({ minimum: 1, maximum: 4 }),
  outcome: s.enum(['answered', 'cancelled', 'superseded', 'error'] as const),
  items: s.optional(
    s.array(
      s.object({
        id: s.string({ minLength: 1, maxLength: 40 }),
        question: s.string({ minLength: 1, maxLength: 300 }),
        answer: s.string({ maxLength: 1000 }),
      }),
      { maxItems: 4 },
    ),
  ),
})

/**
 * Single source of truth of foundational kernel tool names installed under `helmx-core`
 * (`packages/kernel/src/runtime/tool-registry.ts`). Consumed by `PluginHost` /
 * `CapabilityRegistry` to reject plugin tool registrations that collide with kernel tools
 * without coupling the plugin host to runtime tool implementations.
 */
export const KERNEL_TOOL_NAMES = [
  'bash',
  'read',
  'write',
  'edit',
  'read_artifact',
  'register_artifact',
  'run_action',
  'ask_user',
  'load_skill',
] as const

export type KernelToolName = (typeof KERNEL_TOOL_NAMES)[number]

/** Shared lookup map from kernel built-in tool name to its declared `presentationMetaSchema`. */
export const KERNEL_TOOL_PRESENTATION_META_SCHEMAS: Readonly<Record<string, JsonSchema>> = {
  read: READ_TOOL_META_SCHEMA,
  write: WRITE_TOOL_META_SCHEMA,
  edit: EDIT_TOOL_RESULT_SCHEMA,
  bash: BASH_TOOL_META_SCHEMA,
  register_artifact: ARTIFACT_REGISTER_META_SCHEMA,
  read_artifact: ARTIFACT_READ_META_SCHEMA,
  ask_user: ASK_USER_TOOL_META_SCHEMA,
}
