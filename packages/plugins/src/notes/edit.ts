/**
 * Targeted, CAS-protected Markdown editing (`builtin:notes.edit`) for `builtin:notes`.
 */
import { HelmxError, type ScopedNodeFs, type TargetPathRef } from '@helmx/protocol'
import {
  NOTES_EDIT_MAX_BATCH_EDITS,
  NOTES_MAX_FILE_BYTES,
  type EditNoteInput,
  type EditNoteResult,
  type NoteTextEdit,
} from './contracts.js'
import { normalizeNoteTitleSource } from './frontmatter.js'
import { mapScopedFsNoteError, normalizeNoteRelPath, splitNoteLines } from './vault.js'

const RAW_RECORD_SPLIT_RE = /(?:^|\n)---[ \t]*\n{1,2}###[ \t]+原始记录[ \t]*(?:\n|$)/g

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
  withTargetLock<T>(
    target: TargetPathRef,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T>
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
    return { relPath, mode: { kind: 'replace', edits: [validateSingleReplacement(input.oldText, input.newText, 'edit')] }, ...shaField }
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

function buildLfIndexMap(src: string): { lfText: string; origOffsets: number[] } {
  let lfText = ''
  const origOffsets: number[] = []
  for (let i = 0; i < src.length; i += 1) {
    origOffsets.push(i)
    if (src[i] === '\r' && src[i + 1] === '\n') {
      lfText += '\n'
      i += 1
    } else {
      lfText += src[i]!
    }
  }
  origOffsets.push(src.length)
  return { lfText, origOffsets }
}

function lineNumberAtLfOffset(lfText: string, pos: number): number {
  let line = 1
  for (let i = 0; i < pos; i += 1) {
    if (lfText[i] === '\n') line += 1
  }
  return line
}

export function applyNoteReplacements(
  rawContent: string,
  edits: readonly NoteTextEdit[],
  relPath: string,
): { nextContent: string; appliedEdits: number } {
  const hasBom = rawContent.startsWith('\uFEFF')
  let working = hasBom ? rawContent.slice(1) : rawContent
  const defaultEol: '\r\n' | '\n' = working.includes('\r\n') ? '\r\n' : '\n'

  for (let editIndex = 0; editIndex < edits.length; editIndex += 1) {
    const edit = edits[editIndex]!
    const normOld = edit.oldText.replace(/\r\n/g, '\n')
    const normNew = edit.newText.replace(/\r\n/g, '\n')
    const { lfText, origOffsets } = buildLfIndexMap(working)

    const matchPositions: number[] = []
    let searchFrom = 0
    while (searchFrom <= lfText.length - normOld.length) {
      const found = lfText.indexOf(normOld, searchFrom)
      if (found === -1) break
      matchPositions.push(found)
      searchFrom = found + 1
    }

    if (matchPositions.length === 0) {
      throw new HelmxError(
        'notes_edit_not_found',
        `Edit ${editIndex + 1} could not find a matching occurrence of oldText in '${relPath}'`,
        400,
        { path: relPath, editIndex },
      )
    }
    if (matchPositions.length >= 2) {
      const lines = matchPositions.map((pos) => lineNumberAtLfOffset(lfText, pos))
      throw new HelmxError(
        'notes_edit_ambiguous',
        `Edit ${editIndex + 1} matched ${matchPositions.length} locations in '${relPath}' at lines ${lines.join(', ')}; provide more surrounding context to disambiguate`,
        409,
        { path: relPath, editIndex, matchCount: matchPositions.length, lines },
      )
    }

    const pos = matchPositions[0]!
    const origStart = origOffsets[pos]!
    const origEnd = origOffsets[pos + normOld.length]!
    const matchedSlice = working.slice(origStart, origEnd)
    const sliceEol: '\r\n' | '\n' = matchedSlice.includes('\r\n')
      ? '\r\n'
      : matchedSlice.includes('\n')
        ? '\n'
        : defaultEol
    const appliedNew = sliceEol === '\r\n' ? normNew.replace(/\n/g, '\r\n') : normNew
    working = `${working.slice(0, origStart)}${appliedNew}${working.slice(origEnd)}`
  }

  return { nextContent: hasBom ? `\uFEFF${working}` : working, appliedEdits: edits.length }
}

function locateFrontmatterPrefixEndLf(lfText: string): { afterFmLf: number; hasUnclosedFrontmatter: boolean } {
  if (!lfText.startsWith('---')) return { afterFmLf: 0, hasUnclosedFrontmatter: false }
  const firstNewline = lfText.indexOf('\n')
  if (firstNewline === -1 || lfText.slice(0, firstNewline).trim() !== '---') {
    return { afterFmLf: 0, hasUnclosedFrontmatter: false }
  }
  const lines = lfText.slice(firstNewline + 1).split('\n')
  let closeLineEndOffset = firstNewline + 1
  let foundClose = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed === '---' || trimmed === '...') {
      closeLineEndOffset += line.length
      foundClose = true
      break
    }
    closeLineEndOffset += line.length + 1
  }
  if (!foundClose) return { afterFmLf: 0, hasUnclosedFrontmatter: true }
  let prefixEnd = closeLineEndOffset
  while (prefixEnd < lfText.length && lfText[prefixEnd] === '\n') prefixEnd += 1
  return { afterFmLf: prefixEnd, hasUnclosedFrontmatter: false }
}

export function appendToNoteBody(rawContent: string, appendText: string): string {
  const hasBom = rawContent.startsWith('\uFEFF')
  const withoutBom = hasBom ? rawContent.slice(1) : rawContent
  const eol: '\r\n' | '\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normAppend = appendText.replace(/\r\n/g, '\n')
  const trimmedBothAppend = normAppend.replace(/^\n+|\n+$/g, '')
  const formattedAppend = eol === '\r\n' ? trimmedBothAppend.replace(/\n/g, '\r\n') : trimmedBothAppend
  const wrapBom = (s: string): string => (hasBom ? `\uFEFF${s}` : s)

  const { lfText, origOffsets } = buildLfIndexMap(withoutBom)
  const { afterFmLf, hasUnclosedFrontmatter } = locateFrontmatterPrefixEndLf(lfText)

  if (!hasUnclosedFrontmatter) {
    const restLf = lfText.slice(afterFmLf)
    let lastMatch: { index: number; length: number } | undefined
    RAW_RECORD_SPLIT_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = RAW_RECORD_SPLIT_RE.exec(restLf)) !== null) {
      lastMatch = { index: m.index, length: m[0].length }
    }
    if (lastMatch !== undefined) {
      let suffixStartLf = afterFmLf + lastMatch.index
      while (suffixStartLf > afterFmLf && lfText[suffixStartLf - 1] === '\n') suffixStartLf -= 1
      const beforeSuffix = withoutBom.slice(0, origOffsets[suffixStartLf]!)
      const rawRecordSuffix = withoutBom.slice(origOffsets[suffixStartLf]!)
      const suffixLeadingNewlines = rawRecordSuffix.startsWith(`${eol}${eol}`)
        ? rawRecordSuffix
        : `${eol}${eol}${rawRecordSuffix.replace(/^(?:\r?\n)+/, '')}`
      const needsSep = suffixStartLf > afterFmLf || (beforeSuffix !== '' && !beforeSuffix.endsWith(eol))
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

export async function editVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: EditNoteInput,
  deps: EditVaultNoteWithFsDeps,
): Promise<EditVaultNoteInternalResult> {
  const params = validateEditParams(input)
  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError('not_found', `Note '${params.relPath}' not found`, 404, { path: params.relPath })
    }
    mapScopedFsNoteError(err, params.relPath)
  }

  return deps.withTargetLock(
    { nodeId: fs.nodeId, path: canonRoot },
    async () => {
      const maxAttempts = params.expectedSha256 !== undefined ? 1 : 2
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let read
        try {
          read = await fs.readText(params.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
        } catch (err) {
          mapScopedFsNoteError(err, params.relPath)
        }

        if (params.expectedSha256 !== undefined && read.sha256 !== params.expectedSha256) {
          throw new HelmxError(
            'conflict',
            `Note '${params.relPath}' was modified on disk (expected sha256 '${params.expectedSha256}', actual '${read.sha256}')`,
            409,
            { path: params.relPath, expectedSha256: params.expectedSha256, actualSha256: read.sha256 },
          )
        }

        const { nextContent, appliedEdits } =
          params.mode.kind === 'replace'
            ? applyNoteReplacements(read.content, params.mode.edits, params.relPath)
            : { nextContent: appendToNoteBody(read.content, params.mode.append), appliedEdits: 1 }

        const normalizedContent = normalizeNoteTitleSource(nextContent)
        assertEditedSizeWithinLimit(normalizedContent, params.relPath)
        const safeContent = deps.redact(normalizedContent)
        assertEditedSizeWithinLimit(safeContent, params.relPath)

        try {
          const written = await fs.writeTextCas(params.relPath, safeContent, {
            expectedSha256: params.expectedSha256 ?? read.sha256,
            maxBytes: NOTES_MAX_FILE_BYTES,
            mkdirParents: false,
            signal: deps.signal,
          })
          return {
            path: params.relPath,
            content: safeContent,
            sha256: written.sha256,
            modifiedAt: Math.round(written.mtimeMs),
            size: written.size,
            totalLines: splitNoteLines(safeContent).length,
            appliedEdits,
          }
        } catch (err) {
          if (
            err instanceof HelmxError &&
            err.code === 'conflict' &&
            params.expectedSha256 === undefined &&
            attempt < maxAttempts
          ) {
            continue
          }
          mapScopedFsNoteError(err, params.relPath)
        }
      }
      throw new HelmxError('conflict', `Note '${params.relPath}' was concurrently modified on disk`, 409, {
        path: params.relPath,
      })
    },
    { signal: deps.signal },
  )
}
