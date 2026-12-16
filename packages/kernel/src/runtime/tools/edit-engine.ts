/**
 * Thin kernel adapter over `@helmx/env-io`'s shared text-editing engine for the built-in `edit` tool
 * (zero IO; shared identically by local and remote nodes).
 *
 * Preserves the kernel `edit` tool's exact exported signatures and contracts:
 * - `prepareEditArguments` re-exported directly from `@helmx/env-io`;
 * - `extractEditOperations` returns `{ ok: false; error: string }` (`edit_failed: ...`);
 * - `applyEditOperations` delegates to `applyTextEdits(..., { displayPath: absPath, redact })` (exact-match
 *   writes; the engine's normalization is diagnostic only) and returns `updatedFileContent` + `lfOriginal` /
 *   `lfUpdated` / `appliedSpans` for `computeMultiEditDiff`, plus the structured error for diagnostics.
 */
import {
  applyTextEdits,
  extractEditOperations as extractTextEditOperations,
  prepareEditArguments,
  type NormalizedTextEditOperation,
  type TextEditError,
} from '@helmx/env-io'
import type { EditReplacedSpan } from '../tool-edit-diff.js'

export { prepareEditArguments }
export type { TextEditError }

export type EditOperation = NormalizedTextEditOperation

export type ExtractEditOperationsResult =
  | { ok: true; operations: EditOperation[] }
  | { ok: false; error: string; detail: TextEditError }

export type ApplyEditsResult =
  | {
      ok: true
      updatedFileContent: string
      lfOriginal: string
      lfUpdated: string
      appliedSpans: EditReplacedSpan[]
      totalReplacements: number
      /** `false` when the result is byte-identical to the input. */
      changed: boolean
    }
  | { ok: false; error: string; detail: TextEditError }

/** Validate and normalize either single-edit (`oldText`/`newText`) or batch (`edits[]`) request shape. */
export function extractEditOperations(rawInput: unknown): ExtractEditOperationsResult {
  const result = extractTextEditOperations(rawInput)
  if (!result.ok) {
    return { ok: false, error: `edit_failed: ${result.error.message}`, detail: result.error }
  }
  return { ok: true, operations: result.operations }
}

/**
 * Match (exactly) and apply all operations atomically against `rawContent`.
 * Preserves UTF-8 BOM and untouched lines' exact line separators; produces exact LF before/after texts
 * and sorted spans for `computeMultiEditDiff`.
 */
export function applyEditOperations(
  rawContent: string,
  operations: readonly EditOperation[],
  absPath: string,
  redact: (text: string) => string,
): ApplyEditsResult {
  const result = applyTextEdits(rawContent, operations, { displayPath: absPath, redact })
  if (!result.ok) {
    return { ok: false, error: `edit_failed: ${result.error.code}: ${result.error.message}`, detail: result.error }
  }
  return {
    ok: true,
    updatedFileContent: result.updatedContent,
    lfOriginal: result.lfOriginal,
    lfUpdated: result.lfUpdated,
    appliedSpans: result.appliedSpans,
    totalReplacements: result.totalReplacements,
    changed: result.changed,
  }
}
