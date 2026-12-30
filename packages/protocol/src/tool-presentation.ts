/** Tool presentation metadata schemas, limits, and browser-safe edit result validator. */
import type { JsonSchema } from './plugin-dto.js'
import type { ToolViewSpec } from './ui.js'
import { contextReferenceSchema } from './context-reference.js'
import { parseNavigationTarget } from './navigation-target.js'
import { s, SCHEMA_PRIMITIVES, type Infer, type Schema } from './schema-builder.js'
import { validateMiniSchemaNode } from './mini-schema.js'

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

// A percent-encoded screen route can exceed the composer target limit. Keep it in the
// receipt for navigation and project a bounded reference when attaching to a message.
const documentReference = s.extend(contextReferenceSchema, {
  target: s.optional(s.string({ minLength: 1, maxLength: 8192, pattern: /^[^\x00-\x1f\x7f]+$/ })),
})
const changedDocument = { reference: documentReference, path: nonEmpty }
export const TOOL_CREATE_CHANGE_SCHEMA = s.object({ ...changedDocument, openInWorkbench: s.boolean() })
export const TOOL_EDIT_CHANGE_SCHEMA = s.object({
  ...changedDocument, replaced: s.boolean(), diff: TOOL_EDIT_DIFF_SCHEMA,
  hints: s.optional(s.array(s.string(), { maxItems: 3 })),
})
export type ToolChange = Infer<typeof TOOL_CREATE_CHANGE_SCHEMA> | Infer<typeof TOOL_EDIT_CHANGE_SCHEMA>

/** Only an active view can attribute a whole-document change to its own provider. */
export function readToolChange(meta: unknown, view: { pluginId: string; spec: Pick<ToolViewSpec, 'change'> } | undefined): ToolChange | undefined {
  const kind = view?.spec.change
  if (!view || !kind || !meta) return
  const schema = kind === 'edit' ? TOOL_EDIT_CHANGE_SCHEMA : TOOL_CREATE_CHANGE_SCHEMA
  if (validateMiniSchemaNode(schema, meta, 'change')) return
  const change = meta as ToolChange
  const { reference } = change
  if (reference.provider !== view.pluginId || reference.quote || reference.range || !change.path.trim()) return
  if (reference.target !== undefined) {
    const route = parseNavigationTarget(reference.target)
    if (route?.kind !== 'screen' || route.pluginId !== view.pluginId) return
  }
  if ('diff' in change && change.diff.rows.reduce((sum, row) => sum + row.text.length, 0) > TOOL_DIFF_MAX_TEXT_CHARS) return
  return change
}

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

export function validateEditToolResult(value: unknown): EditToolResultValidation {
  const error = validateMiniSchemaNode(EDIT_TOOL_RESULT_SCHEMA, value, '(root)')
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
