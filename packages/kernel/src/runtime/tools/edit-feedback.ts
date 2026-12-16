import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import { EDIT_TOOL_RESULT_SCHEMA, s, SCHEMA_PRIMITIVES } from '@helmx/protocol'
import { checkEditSnapshot, formatRevisionLine, type NormalizedTextEditOperation, type TextEditError } from '@helmx/env-io'

const position = s.optional(SCHEMA_PRIMITIVES.safePositiveInt)
const index = s.optional(SCHEMA_PRIMITIVES.safeNonNegativeInt)
const errorSchema = s.object({
  code: SCHEMA_PRIMITIVES.nonEmptyString, message: s.string(), editIndex: index, conflictingEditIndex: index,
  line: position, endLine: position, column: position, matchCount: index,
  matchLines: s.optional(s.array(SCHEMA_PRIMITIVES.safePositiveInt, { maxItems: 4 })),
})

// Failed edits are not applied diffs. Keep error data out of the Web's presentation contract.
export const editStructuredOutput = {
  oneOf: [EDIT_TOOL_RESULT_SCHEMA, s.object({ error: errorSchema, revision: s.optional(s.string()) })],
}

type Failure = Omit<TextEditError, 'code'> & { code: TextEditError['code'] | 'unsafe_snapshot' | 'revision_conflict' }

export function editFailure(detail: Failure, redact: (text: string) => string, revision?: string): ToolExecutionResult {
  const { code } = detail
  const message = redact(detail.message)
  const match = detail.closestMatch
  const line = match?.line ?? detail.line
  const error = {
    code, message,
    ...(line !== undefined ? { line } : {}),
    ...(match ? { column: match.column, endLine: match.endLine } : {}),
    ...(detail.editIndex !== undefined ? { editIndex: detail.editIndex } : {}),
    ...(detail.conflictingEditIndex !== undefined ? { conflictingEditIndex: detail.conflictingEditIndex } : {}),
    ...(detail.matchCount !== undefined ? { matchCount: detail.matchCount } : {}),
    ...(detail.matchLines ? { matchLines: detail.matchLines.slice(0, 4) } : {}),
  }
  return {
    isError: true,
    output: [{ type: 'text', text: `edit_failed: ${code}: ${message}` }],
    structuredOutput: { error, ...(revision ? { revision } : {}) },
  }
}

export function checkEditRevision(
  raw: string, nodeId: string, path: string, expected: string | undefined,
  ops: readonly NormalizedTextEditOperation[], redact: (text: string) => string,
): ToolExecutionResult | undefined {
  const failure = checkEditSnapshot(raw, nodeId, path, expected, ops, redact)
  if (!failure) return undefined
  if (failure.code === 'unsafe_snapshot') return editFailure(failure, redact)
  const message = `${failure.message} Recheck line numbers with read(editable:true) before retrying.\n${formatRevisionLine(failure.revision)}\n${failure.numberedContent}`
  return editFailure({ ...failure, message }, redact, failure.revision)
}
