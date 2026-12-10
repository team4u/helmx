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

const RAW_RECORD_SPLIT_RE = /(?:^|\r?\n)---[ \t]*(?:\r?\n){1,2}###[ \t]+原始记录[ \t]*(?:\r?\n|$)/g

type NormalizedEditMode =
  | { kind: 'replace'; edits: NoteTextEdit[] }
  | { kind: 'append'; append: string }

interface NormalizedEditParams {
  relPath: string
  mode: NormalizedEditMode
  expectedSha256?: string
}

export interface EditVaultNoteInternalResult extends Omit<EditNoteResult, 'vault' | 'nodeId' | 'target'> {
  content: string
}

export interface EditVaultNoteWithFsDeps {
  redact: (text: string) => string
  signal?: AbortSignal
}

function assertEditedSizeWithinLimit(content: string, relPath: string): void {
  const bytes = Buffer.byteLength(content, 'utf-8')
  if (bytes > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Edited note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${bytes} bytes)`,
      413,
      { path: relPath, size: bytes, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
}

function validateSingleReplacement(oldText: unknown, newText: unknown, label: string): NoteTextEdit {
  if (typeof oldText !== 'string' || oldText.length === 0) {
    throw new HelmxError('validation_error', `${label}.oldText must be a non-empty string`, 400)
  }
  if (typeof newText !== 'string') {
    throw new HelmxError('validation_error', `${label}.newText must be a string`, 400)
  }
  if (oldText === newText) {
    throw new HelmxError('validation_error', `${label}.newText must differ from ${label}.oldText`, 400)
  }
  return { oldText, newText }
}

function validateEditParams(input: EditNoteInput): NormalizedEditParams {
  const relPath = normalizeNoteRelPath(input.path)
  const hasSingle = input.oldText !== undefined || input.newText !== undefined
  const hasBatch = input.edits !== undefined
  const hasAppend = input.append !== undefined
  if ((hasSingle ? 1 : 0) + (hasBatch ? 1 : 0) + (hasAppend ? 1 : 0) !== 1) {
    throw new HelmxError(
      'validation_error',
      'Specify exactly one edit mode: "oldText"+"newText", "edits", or "append"',
      400,
    )
  }

  let expectedSha256: string | undefined
  if (input.expectedSha256 !== undefined) {
    if (typeof input.expectedSha256 !== 'string' || input.expectedSha256.trim().length === 0) {
      throw new HelmxError('validation_error', '"expectedSha256" must be a non-empty string', 400)
    }
    expectedSha256 = input.expectedSha256.trim()
  }
  const shaField = expectedSha256 !== undefined ? { expectedSha256 } : {}

  if (hasSingle) {
    if (input.oldText === undefined || input.newText === undefined) {
      throw new HelmxError(
        'validation_error',
        'Both "oldText" and "newText" are required for single replacement mode',
        400,
      )
    }
    return {
      relPath,
      mode: { kind: 'replace', edits: [validateSingleReplacement(input.oldText, input.newText, 'edit')] },
      ...shaField,
    }
  }

  if (hasBatch) {
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      throw new HelmxError('validation_error', '"edits" must be a non-empty array', 400)
    }
    if (input.edits.length > NOTES_EDIT_MAX_BATCH_EDITS) {
      throw new HelmxError('validation_error', `"edits" cannot exceed ${NOTES_EDIT_MAX_BATCH_EDITS} items`, 400, {
        maxEdits: NOTES_EDIT_MAX_BATCH_EDITS,
        count: input.edits.length,
      })
    }
    const validated = input.edits.map((item, i) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new HelmxError('validation_error', `"edits[${i}]" must be an object with oldText and newText`, 400, {
          index: i,
        })
      }
      return validateSingleReplacement(item.oldText, item.newText, `edits[${i}]`)
    })
    return { relPath, mode: { kind: 'replace', edits: validated }, ...shaField }
  }

  if (typeof input.append !== 'string' || input.append.trim().length === 0) {
    throw new HelmxError('validation_error', '"append" must be a non-empty string', 400)
  }
  return { relPath, mode: { kind: 'append', append: input.append }, ...shaField }
}

function locateFrontmatterPrefixEnd(text: string): { afterFm: number; hasUnclosedFrontmatter: boolean } {
  if (!text.startsWith('---')) return { afterFm: 0, hasUnclosedFrontmatter: false }
  const firstNewline = text.indexOf('\n')
  if (firstNewline === -1 || text.slice(0, firstNewline).trim() !== '---') {
    return { afterFm: 0, hasUnclosedFrontmatter: false }
  }

  let cursor = firstNewline + 1
  let closeLineEnd = -1
  while (cursor <= text.length) {
    const nextNewline = text.indexOf('\n', cursor)
    const lineEnd = nextNewline === -1 ? text.length : nextNewline
    const trimmed = text.slice(cursor, lineEnd).trim()
    if (trimmed === '---' || trimmed === '...') {
      closeLineEnd = lineEnd
      break
    }
    if (nextNewline === -1) break
    cursor = nextNewline + 1
  }

  if (closeLineEnd === -1) return { afterFm: 0, hasUnclosedFrontmatter: true }
  let prefixEnd = closeLineEnd
  while (prefixEnd < text.length) {
    if (text[prefixEnd] === '\r' && text[prefixEnd + 1] === '\n') {
      prefixEnd += 2
    } else if (text[prefixEnd] === '\n') {
      prefixEnd += 1
    } else {
      break
    }
  }
  return { afterFm: prefixEnd, hasUnclosedFrontmatter: false }
}

export function appendToNoteBody(rawContent: string, appendText: string): string {
  const hasBom = rawContent.startsWith('\uFEFF')
  const withoutBom = hasBom ? rawContent.slice(1) : rawContent
  const eol: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normAppend = appendText.replace(/\r\n/g, '\n')
  const trimmedBothAppend = normAppend.replace(/^\n+|\n+$/g, '')
  const formattedAppend = eol === '\r\n' ? trimmedBothAppend.replace(/\n/g, '\r\n') : trimmedBothAppend
  const wrapBom = (s: string): string => (hasBom ? `\uFEFF${s}` : s)

  const { afterFm, hasUnclosedFrontmatter } = locateFrontmatterPrefixEnd(withoutBom)

  if (!hasUnclosedFrontmatter) {
    const rest = withoutBom.slice(afterFm)
    let lastMatchIndex: number | undefined
    RAW_RECORD_SPLIT_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = RAW_RECORD_SPLIT_RE.exec(rest)) !== null) {
      lastMatchIndex = m.index
    }
    if (lastMatchIndex !== undefined) {
      let suffixStart = afterFm + lastMatchIndex
      while (suffixStart > afterFm) {
        if (withoutBom[suffixStart - 1] === '\n') {
          suffixStart -= suffixStart >= afterFm + 2 && withoutBom[suffixStart - 2] === '\r' ? 2 : 1
        } else {
          break
        }
      }
      const beforeSuffix = withoutBom.slice(0, suffixStart)
      const rawRecordSuffix = withoutBom.slice(suffixStart)
      const suffixLeadingNewlines = rawRecordSuffix.startsWith(`${eol}${eol}`)
        ? rawRecordSuffix
        : `${eol}${eol}${rawRecordSuffix.replace(/^(?:\r?\n)+/, '')}`
      const needsSep = suffixStart > afterFm || (beforeSuffix !== '' && !beforeSuffix.endsWith(eol))
      return wrapBom(`${needsSep ? `${beforeSuffix}${eol}${eol}` : beforeSuffix}${formattedAppend}${suffixLeadingNewlines}`)
    }
  }

  if (withoutBom === '') return wrapBom(eol === '\r\n' ? normAppend.replace(/\n/g, '\r\n') : normAppend)
  const trailing = withoutBom.endsWith('\n') || normAppend.endsWith('\n') ? eol : ''
  const sep =
    withoutBom.endsWith(`${eol}${eol}`) || withoutBom.endsWith('\n\n')
      ? ''
      : withoutBom.endsWith(eol) || withoutBom.endsWith('\n')
        ? eol
        : `${eol}${eol}`
  return wrapBom(`${withoutBom}${sep}${formattedAppend}${trailing}`)
}

function mapEditScopedFsError(err: unknown, relPath: string): never {
  if (err instanceof HelmxError) {
    const details: Record<string, unknown> = { ...(err.details ?? {}), path: relPath }
    switch (err.code) {
      case 'edit_not_found': {
        const editIndex = typeof details['editIndex'] === 'number' ? details['editIndex'] : 0
        const closest = details['closestMatch'] as
          | {
              line?: number
              column?: number
              fileSnippet?: string
              expectedSnippet?: string
              unicodeClues?: string[]
            }
          | undefined
        const closestSuffix =
          closest !== undefined && typeof closest.line === 'number' && typeof closest.column === 'number'
            ? `. Closest match near line ${closest.line}, col ${closest.column}: file has ${closest.fileSnippet ?? ''} where oldText has ${closest.expectedSnippet ?? ''}${Array.isArray(closest.unicodeClues) && closest.unicodeClues.length > 0 ? ` [${closest.unicodeClues.join('; ')}]` : ''}`
            : ''
        throw new HelmxError(
          'notes_edit_not_found',
          `Edit ${editIndex + 1} could not find a matching occurrence of oldText in '${relPath}'${closestSuffix}`,
          400,
          details,
        )
      }
      case 'edit_ambiguous': {
        const editIndex = typeof details['editIndex'] === 'number' ? details['editIndex'] : 0
        const lines = Array.isArray(details['lines'])
          ? details['lines'].filter((n): n is number => typeof n === 'number')
          : []
        const matchCount = typeof details['matchCount'] === 'number' ? details['matchCount'] : lines.length
        const linesSuffix = lines.length > 0 ? ` at lines ${lines.join(', ')}` : ''
        throw new HelmxError(
          'notes_edit_ambiguous',
          `Edit ${editIndex + 1} matched ${matchCount} locations in '${relPath}'${linesSuffix}; provide more surrounding context to disambiguate`,
          409,
          details,
        )
      }
      case 'edit_overlap': {
        const editIndex = typeof details['editIndex'] === 'number' ? details['editIndex'] : 0
        const conflictingEditIndex =
          typeof details['conflictingEditIndex'] === 'number' ? details['conflictingEditIndex'] : undefined
        const pairLabel =
          conflictingEditIndex !== undefined && conflictingEditIndex !== editIndex
            ? `Edits ${editIndex + 1} and ${conflictingEditIndex + 1}`
            : `Edit ${editIndex + 1}`
        throw new HelmxError(
          'notes_edit_overlap',
          `${pairLabel} overlap in '${relPath}'; merge adjacent changes into a single edit`,
          409,
          details,
        )
      }
      case 'invalid_utf8':
        throw new HelmxError('validation_error', err.message, 400, details)
      default:
        break
    }
  }
  mapScopedFsNoteError(err, relPath)
}

export async function editVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: EditNoteInput,
  deps: EditVaultNoteWithFsDeps,
): Promise<EditVaultNoteInternalResult> {
  const params = validateEditParams(input)

  if (params.mode.kind === 'replace') {
    const edits = params.mode.edits
    try {
      const edited = await fs.editText(params.relPath, edits, {
        fuzzy: false,
        ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
        maxBytes: NOTES_MAX_FILE_BYTES,
        redact: deps.redact,
        transformContent: (next) => {
          const safe = deps.redact(next)
          assertEditedSizeWithinLimit(safe, params.relPath)
          return safe
        },
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      })
      return {
        path: params.relPath,
        content: edited.content,
        sha256: edited.sha256,
        modifiedAt: Math.round(edited.mtimeMs),
        size: edited.size,
        totalLines: splitNoteLines(edited.content).length,
        appliedEdits: edited.totalReplacements,
      }
    } catch (err) {
      mapEditScopedFsError(err, params.relPath)
    }
  }

  const appendText = params.mode.append
  try {
    const updated = await fs.updateTextCas(
      params.relPath,
      ({ content }) => {
        const next = appendToNoteBody(content, appendText)
        assertEditedSizeWithinLimit(next, params.relPath)
        const safe = deps.redact(next)
        assertEditedSizeWithinLimit(safe, params.relPath)
        return safe
      },
      {
        ...(params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {}),
        maxBytes: NOTES_MAX_FILE_BYTES,
        ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
      },
    )
    return {
      path: params.relPath,
      content: updated.content,
      sha256: updated.sha256,
      modifiedAt: Math.round(updated.mtimeMs),
      size: updated.size,
      totalLines: splitNoteLines(updated.content).length,
      appliedEdits: 1,
    }
  } catch (err) {
    mapEditScopedFsError(err, params.relPath)
  }
}
