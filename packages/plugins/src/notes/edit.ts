/**
 * Targeted, CAS-protected Markdown editing (`builtin:notes.edit`) for `builtin:notes`.
 */
import { HelmxError, type ScopedNodeFs } from '@helmx/protocol'
import {
  NOTES_EDIT_MAX_BATCH_EDITS,
  NOTES_MAX_FILE_BYTES,
  type EditNoteInput,
  type EditNoteResult,
  type NoteTextEdit,
} from './contracts.js'
import { mapScopedFsNoteError, normalizeNoteRelPath, splitNoteLines } from './vault.js'

type NormalizedEditMode = { kind: 'replace'; edits: NoteTextEdit[] } | { kind: 'append'; append: string }
interface NormalizedEditParams { relPath: string; mode: NormalizedEditMode; expectedSha256?: string }

export interface EditVaultNoteInternalResult extends Omit<EditNoteResult, 'vault' | 'nodeId' | 'target'> { content: string }
export interface EditVaultNoteWithFsDeps { redact: (text: string) => string; signal?: AbortSignal }

function assertEditedSizeWithinLimit(content: string, relPath: string): void {
  const bytes = Buffer.byteLength(content, 'utf-8')
  if (bytes > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError('notes_file_too_large', `Edited note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${bytes} bytes)`, 413, {
      path: relPath, size: bytes, maxBytes: NOTES_MAX_FILE_BYTES,
    })
  }
}

function validateSingleReplacement(
  oldText: unknown, newText: unknown, replaceAll: unknown, allowEmbeddedMatch: unknown, label: string,
): NoteTextEdit {
  if (typeof oldText !== 'string' || !oldText) throw new HelmxError('validation_error', `${label}.oldText must be a non-empty string`, 400)
  if (typeof newText !== 'string') throw new HelmxError('validation_error', `${label}.newText must be a string`, 400)
  if (oldText === newText) throw new HelmxError('validation_error', `${label}.newText must differ from ${label}.oldText`, 400)
  if (replaceAll !== undefined && typeof replaceAll !== 'boolean') throw new HelmxError('validation_error', `${label}.replaceAll must be a boolean`, 400)
  if (allowEmbeddedMatch !== undefined && typeof allowEmbeddedMatch !== 'boolean') throw new HelmxError('validation_error', `${label}.allowEmbeddedMatch must be a boolean`, 400)
  return {
    oldText, newText,
    ...(replaceAll === true ? { replaceAll: true } : {}),
    ...(allowEmbeddedMatch === true ? { allowEmbeddedMatch: true } : {}),
  }
}

function validateEditParams(input: EditNoteInput): NormalizedEditParams {
  const relPath = normalizeNoteRelPath(input.path)
  const hasSingle = input.oldText !== undefined || input.newText !== undefined
  const hasBatch = input.edits !== undefined
  const hasAppend = input.append !== undefined
  if ((hasSingle ? 1 : 0) + (hasBatch ? 1 : 0) + (hasAppend ? 1 : 0) !== 1) {
    throw new HelmxError('validation_error', 'Specify exactly one edit mode: "oldText"+"newText", "edits", or "append"', 400)
  }
  if (!hasSingle && (input.replaceAll !== undefined || input.allowEmbeddedMatch !== undefined)) {
    throw new HelmxError('validation_error', '"replaceAll" and "allowEmbeddedMatch" at top level are only valid with "oldText"+"newText" single-edit mode', 400)
  }

  let expectedSha256: string | undefined
  if (input.expectedSha256 !== undefined) {
    if (typeof input.expectedSha256 !== 'string' || !input.expectedSha256.trim()) {
      throw new HelmxError('validation_error', '"expectedSha256" must be a non-empty string', 400)
    }
    expectedSha256 = input.expectedSha256.trim()
  }
  const shaField = expectedSha256 !== undefined ? { expectedSha256 } : {}

  if (hasSingle) {
    if (input.oldText === undefined || input.newText === undefined) {
      throw new HelmxError('validation_error', 'Both "oldText" and "newText" are required for single replacement mode', 400)
    }
    return { relPath, mode: { kind: 'replace', edits: [validateSingleReplacement(input.oldText, input.newText, input.replaceAll, input.allowEmbeddedMatch, 'edit')] }, ...shaField }
  }

  if (hasBatch) {
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      throw new HelmxError('validation_error', '"edits" must be a non-empty array', 400)
    }
    if (input.edits.length > NOTES_EDIT_MAX_BATCH_EDITS) {
      throw new HelmxError('validation_error', `"edits" cannot exceed ${NOTES_EDIT_MAX_BATCH_EDITS} items`, 400, { maxEdits: NOTES_EDIT_MAX_BATCH_EDITS, count: input.edits.length })
    }
    const validated = input.edits.map((item, i) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new HelmxError('validation_error', `"edits[${i}]" must be an object with oldText and newText`, 400, { index: i })
      }
      return validateSingleReplacement(item.oldText, item.newText, item.replaceAll, item.allowEmbeddedMatch, `edits[${i}]`)
    })
    return { relPath, mode: { kind: 'replace', edits: validated }, ...shaField }
  }

  if (typeof input.append !== 'string' || !input.append.trim()) {
    throw new HelmxError('validation_error', '"append" must be a non-empty string', 400)
  }
  return { relPath, mode: { kind: 'append', append: input.append }, ...shaField }
}

export function appendToNoteBody(rawContent: string, appendText: string): string {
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
    const d: Record<string, unknown> = { ...(err.details ?? {}), path: relPath }
    const idx = (typeof d['editIndex'] === 'number' ? d['editIndex'] : 0) + 1
    if (err.code === 'edit_not_found') {
      const c = d['closestMatch'] as { line?: number; column?: number; fileSnippet?: string; expectedSnippet?: string; unicodeClues?: string[] } | undefined
      const suffix = c && typeof c.line === 'number' && typeof c.column === 'number'
        ? `. Closest match near line ${c.line}, col ${c.column}: file has ${c.fileSnippet ?? ''} where oldText has ${c.expectedSnippet ?? ''}${Array.isArray(c.unicodeClues) && c.unicodeClues.length > 0 ? ` [${c.unicodeClues.join('; ')}]` : ''}`
        : ''
      throw new HelmxError('notes_edit_not_found', `Edit ${idx} could not find a matching occurrence of oldText in '${relPath}'${suffix}`, 400, d)
    }
    if (err.code === 'edit_ambiguous') {
      const lines = Array.isArray(d['lines']) ? d['lines'].filter((n): n is number => typeof n === 'number') : []
      const count = typeof d['matchCount'] === 'number' ? d['matchCount'] : lines.length
      throw new HelmxError('notes_edit_ambiguous', `Edit ${idx} matched ${count} locations in '${relPath}'${lines.length > 0 ? ` at lines ${lines.join(', ')}` : ''}; provide more surrounding context to disambiguate`, 409, d)
    }
    if (err.code === 'edit_overlap') {
      const other = typeof d['conflictingEditIndex'] === 'number' ? d['conflictingEditIndex'] + 1 : undefined
      const label = other !== undefined && other !== idx ? `Edits ${idx} and ${other}` : `Edit ${idx}`
      throw new HelmxError('notes_edit_overlap', `${label} overlap in '${relPath}'; merge adjacent changes into a single edit`, 409, d)
    }
    if (err.code === 'edit_embedded_match') {
      const line = typeof d['line'] === 'number' ? ` at line ${d['line']}` : ''
      const tok = typeof d['surroundingToken'] === 'string' && d['surroundingToken'] ? ` inside "${d['surroundingToken']}"` : ''
      throw new HelmxError('notes_edit_embedded_match', `Edit ${idx} replaceAll matched an embedded identifier${line}${tok} in '${relPath}'; pass allowEmbeddedMatch: true to replace inside longer tokens`, 409, d)
    }
    if (err.code === 'invalid_utf8') throw new HelmxError('validation_error', err.message, 400, d)
  }
  mapScopedFsNoteError(err, relPath)
}

export async function editVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: EditNoteInput,
  deps: EditVaultNoteWithFsDeps,
): Promise<EditVaultNoteInternalResult> {
  const params = validateEditParams(input)
  const commonOpts = {
    ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
    maxBytes: NOTES_MAX_FILE_BYTES,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  }

  try {
    if (params.mode.kind === 'replace') {
      const edited = await fs.editText(params.relPath, params.mode.edits, {
        ...commonOpts,
        fuzzy: false,
        redact: deps.redact,
        transformContent: (next) => {
          const safe = deps.redact(next)
          assertEditedSizeWithinLimit(safe, params.relPath)
          return safe
        },
      })
      return {
        path: params.relPath, content: edited.content, sha256: edited.sha256,
        modifiedAt: Math.round(edited.mtimeMs), size: edited.size,
        totalLines: splitNoteLines(edited.content).length, appliedEdits: edited.totalReplacements,
      }
    }

    const appendText = params.mode.append
    const updated = await fs.updateTextCas(
      params.relPath,
      ({ content }) => {
        const next = appendToNoteBody(content, appendText)
        assertEditedSizeWithinLimit(next, params.relPath)
        const safe = deps.redact(next)
        assertEditedSizeWithinLimit(safe, params.relPath)
        return safe
      },
      commonOpts,
    )
    return {
      path: params.relPath, content: updated.content, sha256: updated.sha256,
      modifiedAt: Math.round(updated.mtimeMs), size: updated.size,
      totalLines: splitNoteLines(updated.content).length, appliedEdits: 1,
    }
  } catch (err) {
    mapEditScopedFsError(err, params.relPath)
  }
}
