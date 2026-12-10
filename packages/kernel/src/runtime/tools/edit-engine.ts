/**
 * Thin kernel adapter over `@helmx/env-io`'s shared text-editing engine for the built-in `edit` tool
 * (zero IO; shared identically by local and remote nodes).
 *
 * Preserves the kernel `edit` tool's exact exported signatures and contracts:
 * - `prepareEditArguments` re-exported directly from `@helmx/env-io`;
 * - `extractEditOperations` returns `{ ok: false; error: string }` (`edit_failed: ...`);
 * - `applyEditOperations` delegates to `applyTextEdits(..., { displayPath: absPath, redact, fuzzy: true })`
 *   and returns `updatedFileContent` + `lfOriginal` / `lfUpdated` / `appliedSpans` for `computeMultiEditDiff`.
 */
import {
  applyTextEdits,
  extractEditOperations as extractTextEditOperations,
  prepareEditArguments,
  type NormalizedTextEditOperation,
} from '@helmx/env-io'
import type { EditReplacedSpan } from '../tool-edit-diff.js'

export { prepareEditArguments }

export type EditOperation = NormalizedTextEditOperation

export type ExtractEditOperationsResult =
  | { ok: true; operations: EditOperation[] }
  | { ok: false; error: string }

export type ApplyEditsResult =
  | {
      ok: true
      updatedFileContent: string
      lfOriginal: string
      lfUpdated: string
      appliedSpans: EditReplacedSpan[]
      totalReplacements: number
    }
  | { ok: false; error: string }

/** Validate and normalize either single-edit (`oldText`/`newText`) or batch (`edits[]`) request shape. */
export function extractEditOperations(rawInput: unknown): ExtractEditOperationsResult {
  const result = extractTextEditOperations(rawInput)
  if (!result.ok) {
    return { ok: false, error: result.error.message }
  }
  return { ok: true, operations: result.operations }
}

/**
 * Match and apply all operations atomically against `rawContent` (with per-item fuzzy fallback enabled).
 * Preserves UTF-8 BOM and untouched lines' exact line separators; produces exact LF before/after texts
 * and sorted spans for `computeMultiEditDiff`.
 */
export function applyEditOperations(
  rawContent: string,
  operations: readonly EditOperation[],
  absPath: string,
  redact: (text: string) => string,
): ApplyEditsResult {
  const result = applyTextEdits(rawContent, operations, {
    displayPath: absPath,
    redact,
    fuzzy: true,
  })
  if (!result.ok) {
    return { ok: false, error: result.error.message }
  }
  return {
    ok: true,
    updatedFileContent: result.updatedContent,
    lfOriginal: result.lfOriginal,
    lfUpdated: result.lfUpdated,
    appliedSpans: result.appliedSpans,
    totalReplacements: result.totalReplacements,
  }
}
