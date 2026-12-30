import { editableRevision, extractEditOperations } from '@helmx/env-io'
import { computeTextEditDiff, editFidelityHints, SCOPED_EDIT_DIFF_MAX_BYTES } from '@helmx/env-io/text-edit-diff'
import { HelmxError, type ScopedNodeFs, type ScopedFsUpdateTextResult, type ToolEditDiff } from '@helmx/protocol'
import { NOTES_EDIT_MAX_BATCH_EDITS, NOTES_MAX_FILE_BYTES, type EditNoteInput, type EditNoteResult } from './contracts.js'
import { mapScopedFsNoteError, splitNoteLines } from './vault.js'
import { normalizeNoteRelPath } from './vault-path.js'

interface EditVaultNoteInternalResult extends Omit<EditNoteResult, 'vault' | 'nodeId' | 'target'> { content: string }
interface EditVaultNoteWithFsDeps { redact: (text: string) => string; signal?: AbortSignal; assertBeforeCommit: () => void }

function appendToNoteBody(rawContent: string, appendText: string): string {
  const hasBom = rawContent.startsWith('\uFEFF')
  const withoutBom = hasBom ? rawContent.slice(1) : rawContent
  const eol: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normAppend = appendText.replace(/\r\n/g, '\n')
  const trimmedBoth = normAppend.replace(/^\n+|\n+$/g, '')
  const formatted = eol === '\r\n' ? trimmedBoth.replace(/\n/g, '\r\n') : trimmedBoth
  const wrap = (s: string): string => (hasBom ? `\uFEFF${s}` : s)
  if (!withoutBom) return wrap(eol === '\r\n' ? normAppend.replace(/\n/g, '\r\n') : normAppend)
  const trailing = withoutBom.endsWith('\n') || normAppend.endsWith('\n') ? eol : ''
  const sep = withoutBom.endsWith(`${eol}${eol}`) || withoutBom.endsWith('\n\n')
    ? ''
    : withoutBom.endsWith(eol) || withoutBom.endsWith('\n') ? eol : `${eol}${eol}`
  return wrap(`${withoutBom}${sep}${formatted}${trailing}`)
}


function mapEditScopedFsError(err: unknown, relPath: string): never {
  if (err instanceof HelmxError) {
    const details = { ...(err.details ?? {}), path: relPath }
    switch (err.code) {
      case 'edit_not_found':
      case 'edit_ambiguous':
      case 'edit_overlap':
      case 'edit_embedded_match':
        throw new HelmxError(`notes_${err.code}`, err.message, err.status, details)
      case 'revision_conflict':
        throw new HelmxError(err.code, `${err.message} Recheck line numbers with notes.read(editable:true) before retrying.`, err.status, details)
      case 'invalid_utf8':
        throw new HelmxError('validation_error', err.message, 400, details)
    }
  }
  mapScopedFsNoteError(err, relPath)
}

function editResult(
  fs: ScopedNodeFs, path: string, updated: ScopedFsUpdateTextResult, diff: ToolEditDiff, appliedEdits: number, redact: (text: string) => string,
): EditVaultNoteInternalResult {
  const revision = editableRevision(fs.nodeId, updated.canonicalPath, updated.content, redact)
  const hints = editFidelityHints(diff)
  return {
    path, content: updated.content, sha256: updated.sha256, modifiedAt: Math.round(updated.mtimeMs), size: updated.size,
    appliedEdits, totalLines: splitNoteLines(updated.content).length, replaced: updated.changed, diff,
    ...(revision !== undefined ? { revision } : {}), ...(hints.length > 0 ? { hints } : {}),
  }
}

export async function editVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: EditNoteInput,
  { redact, signal, assertBeforeCommit }: EditVaultNoteWithFsDeps,
): Promise<EditVaultNoteInternalResult> {
  const { path, vault: _vault, expectedBindingId: _binding, append, expectedSha256, revision, edits, ...fields } = input
  const relPath = normalizeNoteRelPath(path)
  if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !expectedSha256.trim())) {
    throw new HelmxError('validation_error', 'expectedSha256 must be a non-empty string', 400)
  }
  const opts = { expectedSha256: expectedSha256?.trim(), revision, maxBytes: NOTES_MAX_FILE_BYTES, redact, signal }
  try {
    if (append === undefined) {
      if (edits !== undefined && (!Array.isArray(edits) || edits.length > NOTES_EDIT_MAX_BATCH_EDITS)) {
        throw new HelmxError('validation_error', `edits must be an array of at most ${NOTES_EDIT_MAX_BATCH_EDITS} operations`, 400)
      }
      const parsed = extractEditOperations({ ...fields, revision, ...(edits !== undefined ? { edits } : {}) })
      if (!parsed.ok) {
        throw new HelmxError('validation_error', parsed.error.message, 400, {
          ...(parsed.error.editIndex !== undefined ? { editIndex: parsed.error.editIndex } : {}),
        })
      }
      const edited = await fs.editText(relPath, parsed.operations, { ...opts, transformContent(content) {
        assertBeforeCommit()
        return redact(content)
      } })
      return editResult(fs, relPath, edited, edited.diff, edited.totalReplacements, redact)
    }
    if (edits !== undefined || Object.values(fields).some((field) => field !== undefined)) {
      throw new HelmxError('validation_error', 'append cannot be combined with other edit operations', 400)
    }
    if (typeof append !== 'string' || !append.trim() || /[\u0000\uD800-\uDFFF]/u.test(append)) {
      throw new HelmxError('validation_error', 'append must be non-empty Unicode text without NUL', 400)
    }
    let diff: ToolEditDiff | undefined
    const updated = await fs.updateTextCas(relPath, ({ content }) => {
      const next = appendToNoteBody(content, append)
      const size = Buffer.byteLength(next)
      if (size > NOTES_MAX_FILE_BYTES) {
        throw new HelmxError('notes_file_too_large', `Edited note exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit`, 413, { path: relPath, size, maxBytes: NOTES_MAX_FILE_BYTES })
      }
      assertBeforeCommit()
      const safe = redact(next)
      diff = computeTextEditDiff(content, safe, redact, { maxDetailsBytes: SCOPED_EDIT_DIFF_MAX_BYTES })
      return safe
    }, opts)
    return editResult(fs, relPath, updated, diff!, 1, redact)
  } catch (err) {
    mapEditScopedFsError(err, relPath)
  }
}
