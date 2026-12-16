import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import { EDIT_TOOL_RESULT_SCHEMA, s, SCHEMA_PRIMITIVES } from '@helmx/protocol'
import type { NormalizedTextEditOperation, TextEditError } from '@helmx/env-io'
import { containsRedactions, fileRevision, formatNumberedLines, formatRevisionLine, lineFitsView, splitRawLines } from './edit-revision.js'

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

function revisionConflict(
  raw: string, revision: string, ops: readonly NormalizedTextEditOperation[], redact: (text: string) => string,
): ToolExecutionResult {
  const lines = splitRawLines(raw)
  const op = ops.find((item) => !('oldText' in item) || 'start' in item)
  const anchor = !op ? 1 : 'start' in op ? op.start : 'before' in op ? op.before : 'after' in op ? op.after : 1
  const line = Math.min(lines.length, anchor)
  const first = Math.max(1, line - 2)
  const rows = lines.slice(first - 1, line + 2).map((text) => text.length > 180 ? '[long line omitted]' : text)
  return editFailure({
    code: 'revision_conflict', line,
    message: `File changed concurrently or the revision belongs to another target. Nothing was written. Recheck line numbers with read(editable:true) before retrying.\n${formatRevisionLine(revision)}\n${formatNumberedLines(first, rows)}`,
  }, redact, revision)
}

/** Reuse a full snapshot for stale feedback. A partial line must never be replaced as a whole. */
export function checkEditRevision(
  raw: string, nodeId: string, path: string, expected: string | undefined,
  ops: readonly NormalizedTextEditOperation[], redact: (text: string) => string,
): ToolExecutionResult | undefined {
  if (raw.includes('\0') || containsRedactions(raw, redact)) {
    return editFailure({ code: 'unsafe_snapshot', message: 'Versioned editing requires unredacted UTF-8 text.' }, redact)
  }
  const current = fileRevision(nodeId, path, raw)
  if (expected !== current) return revisionConflict(raw, current, ops, redact)
  let lines: string[] | undefined
  for (const op of ops) {
    if (!('start' in op) || 'oldText' in op) continue
    lines ??= splitRawLines(raw)
    for (let line = op.start; line <= Math.min(op.end, lines.length); line++) {
      if (!lineFitsView(line, lines[line - 1]!)) {
        return editFailure({ code: 'unsafe_snapshot', line, message: `Line ${line} exceeds the editable view. Use an exact text match.` }, redact)
      }
    }
  }
  return undefined
}
