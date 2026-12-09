/**
 * Deterministic, zero-dependency Markdown YAML frontmatter and trailing
 * `### 原始记录` parser for `builtin:notes`.
 */
import { HelmxError } from '@helmx/protocol'
import type { NoteMetadataField } from './contracts.js'

export interface ParsedNoteMarkdown {
  title: string
  tags: string[]
  extraFields?: NoteMetadataField[]
  body: string
  rawRecord?: string
  excerpt: string
  preview: string
}

export const ILLEGAL_NOTE_TITLE_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/
const MAX_NOTE_FILENAME_BYTES = 200
const RAW_RECORD_SPLIT_RE = /(?:^|\n)---[ \t]*\n{1,2}###[ \t]+原始记录[ \t]*(?:\n|$)/g

/** Derive the single-source note display title directly from its Vault-relative filename (without `.md`). */
export function deriveFilenameTitle(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1)
  return base.replace(/\.md$/i, '') || relPath
}

/**
 * Strictly validates a user-provided note title to be used directly as a cross-OS `.md` filename.
 * Rejects empty strings, hidden leading dots, trailing dots, control chars, and `\/:*?"<>|`.
 */
export function validateNoteFilenameTitle(rawTitle: string): string {
  if (typeof rawTitle !== 'string') {
    throw new HelmxError('validation_error', 'Note title must be a string', 400)
  }
  const trimmed = rawTitle.replace(/[\r\n]+/g, ' ').trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (trimmed.startsWith('.') || trimmed.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot start or end with a dot (.)', 400, { title: rawTitle })
  }
  if (ILLEGAL_NOTE_TITLE_CHARS_RE.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      'Note title cannot contain filename-reserved characters (\\ / : * ? " < > |)',
      400,
      { title: rawTitle },
    )
  }
  const clean = trimmed.replace(/\.md$/i, '').trim()
  if (clean === '' || clean.startsWith('.') || clean.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (Buffer.byteLength(`${clean}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    throw new HelmxError('validation_error', 'Note title is too long for a filename', 400, { title: rawTitle })
  }
  return clean
}

/**
 * Best-effort sanitizer for automated titles (e.g. `create` / `/capture`) so any title produces a
 * human-readable, cross-OS-safe `.md` filename without throwing on punctuation like `/` or `:`.
 */
export function sanitizeNoteFilenameTitle(rawTitle: string, fallback = 'Untitled'): string {
  const cleaned = rawTitle
    .replace(/[\r\n]+/g, ' ')
    .replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '-')
    .replace(/\s{2,}/g, ' ')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  const chars = Array.from(cleaned)
  let bounded = chars.length > 80 ? chars.slice(0, 80).join('').replace(/[.\s-]+$/g, '') : cleaned
  while (bounded !== '' && Buffer.byteLength(`${bounded}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    const arr = Array.from(bounded)
    arr.pop()
    bounded = arr.join('').replace(/[.\s-]+$/g, '')
  }
  return bounded === '' || bounded.startsWith('.') ? fallback : bounded
}

function unescapeDoubleQuoted(inner: string): string {
  try {
    const parsed = JSON.parse(`"${inner}"`)
    if (typeof parsed === 'string') return parsed
  } catch {
    // Fall back to deterministic minimal unescape so malformed quotes never crash.
  }
  return inner.replace(/\\(["\\/nrt])/g, (_m, ch: string) =>
    ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch,
  )
}

function parseScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1)).trim()
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim()
  }
  return trimmed
}

function splitInlineArrayItems(inner: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (quote !== null) {
      current += ch
      if (quote === '"') {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quote = null
      } else if (ch === "'") {
        if (inner[i + 1] === "'") {
          current += "'"
          i += 1
        } else {
          quote = null
        }
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === ',') {
      const val = parseScalar(current)
      if (val !== '') out.push(val)
      current = ''
    } else {
      current += ch
    }
  }
  const tail = parseScalar(current)
  if (tail !== '') out.push(tail)
  return out
}

function parseInlineArray(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    const single = parseScalar(trimmed)
    return single === '' ? [] : [single]
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string | number | boolean => item !== null && item !== undefined && typeof item !== 'object')
        .map((item) => String(item).trim())
        .filter(Boolean)
    }
  } catch {
    // Non-JSON YAML flow list -> quote-aware parser.
  }
  return splitInlineArrayItems(trimmed.slice(1, -1))
}

const dedupeStrings = (values: readonly string[]): string[] => [
  ...new Set(values.map((v) => v.trim()).filter(Boolean)),
]

interface FrontmatterData {
  tags: string[]
  extraFields: NoteMetadataField[]
  rest: string
}

function parseBlockScalarLines(
  fmLines: readonly string[],
  startIndex: number,
  marker: string,
): { value: string; lastIndex: number } {
  const block: string[] = []
  let indent = -1
  let lastIndex = startIndex

  for (let j = startIndex + 1; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    if (raw.trim() === '') {
      block.push('')
      continue
    }
    const leading = raw.length - raw.trimStart().length
    if (indent === -1) {
      if (leading === 0) break
      indent = leading
    }
    if (leading < indent) break
    block.push(raw.slice(indent))
    lastIndex = j
  }

  while (block.length > 0 && block[block.length - 1] === '') block.pop()
  const value = marker.startsWith('>')
    ? block.map((l) => l.trim()).filter(Boolean).join(' ')
    : block.join('\n')
  return { value: value.trim(), lastIndex }
}

function extractFrontmatter(normalizedText: string): FrontmatterData {
  if (!normalizedText.startsWith('---')) return { tags: [], extraFields: [], rest: normalizedText }
  const firstNewline = normalizedText.indexOf('\n')
  if (firstNewline === -1 || normalizedText.slice(0, firstNewline).trim() !== '---') {
    return { tags: [], extraFields: [], rest: normalizedText }
  }

  const lines = normalizedText.slice(firstNewline + 1).split('\n')
  const closeLineIndex = lines.findIndex((l) => {
    const t = l.trim()
    return t === '---' || t === '...'
  })
  if (closeLineIndex === -1) return { tags: [], extraFields: [], rest: normalizedText }

  const fmLines = lines.slice(0, closeLineIndex)
  const rest = lines.slice(closeLineIndex + 1).join('\n')

  const tags: string[] = []
  const extraFields: NoteMetadataField[] = []
  let activeListTarget: { kind: 'tags' } | { kind: 'extra'; field: NoteMetadataField } | undefined

  const assignScalarField = (_key: string, rawKey: string, value: string): void => {
    extraFields.push({ key: rawKey, value })
  }

  for (let i = 0; i < fmLines.length; i += 1) {
    const rawLine = fmLines[i]!
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.*)$/.exec(rawLine)
    if (listMatch !== null && activeListTarget !== undefined) {
      const val = parseScalar(listMatch[1]!)
      if (val !== '') {
        if (activeListTarget.kind === 'tags') tags.push(val)
        else (activeListTarget.field.items ??= []).push(val)
      }
      continue
    }

    activeListTarget = undefined
    const kvMatch = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed)
    if (kvMatch === null) continue
    const rawKey = kvMatch[1]!
    const key = rawKey.toLowerCase()
    const rawValue = kvMatch[2]!.trim()

    if (rawValue === '>' || rawValue === '>-' || rawValue === '|' || rawValue === '|-') {
      const { value, lastIndex } = parseBlockScalarLines(fmLines, i, rawValue)
      i = lastIndex
      assignScalarField(key, rawKey, value)
      continue
    }

    if (key === 'tags') {
      if (rawValue === '') activeListTarget = { kind: 'tags' }
      else tags.push(...parseInlineArray(rawValue))
    } else if (rawValue === '') {
      const field: NoteMetadataField = { key: rawKey }
      let hasList = false
      let nestedIndent = -1
      const nestedLines: string[] = []
      let nestedLast = i
      for (let j = i + 1; j < fmLines.length; j += 1) {
        const nextRaw = fmLines[j]!
        const nextTrimmed = nextRaw.trim()
        if (nextTrimmed === '' || nextTrimmed.startsWith('#')) {
          if (nestedIndent !== -1) nestedLines.push('')
          continue
        }
        if (/^\s*-\s+(.*)$/.test(nextRaw)) {
          if (nestedIndent === -1) hasList = true
          break
        }
        const leading = nextRaw.length - nextRaw.trimStart().length
        if (leading === 0) break
        if (nestedIndent === -1) nestedIndent = leading
        nestedLines.push(nextRaw.slice(Math.min(leading, nestedIndent)))
        nestedLast = j
      }
      if (hasList) {
        field.items = []
        extraFields.push(field)
        activeListTarget = { kind: 'extra', field }
      } else if (nestedLines.length > 0) {
        while (nestedLines.length > 0 && nestedLines[nestedLines.length - 1]!.trim() === '') nestedLines.pop()
        field.value = nestedLines.join('\n')
        extraFields.push(field)
        i = nestedLast
      } else {
        field.value = ''
        extraFields.push(field)
      }
    } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      extraFields.push({ key: rawKey, items: dedupeStrings(parseInlineArray(rawValue)) })
    } else {
      extraFields.push({ key: rawKey, value: parseScalar(rawValue) })
    }
  }

  return {
    tags: dedupeStrings(tags),
    extraFields,
    rest,
  }
}

function splitRawRecord(bodyRaw: string): { body: string; rawRecord?: string } {
  const normalized = bodyRaw.replace(/^\n+/, '')
  let lastMatch: { index: number; length: number } | undefined
  RAW_RECORD_SPLIT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = RAW_RECORD_SPLIT_RE.exec(normalized)) !== null) {
    lastMatch = { index: match.index, length: match[0].length }
  }
  if (lastMatch === undefined) return { body: normalized.trim() }
  const body = normalized.slice(0, lastMatch.index).trim()
  const rawRecord = normalized.slice(lastMatch.index + lastMatch.length).trim()
  return rawRecord !== '' ? { body, rawRecord } : { body }
}

function buildExcerpt(body: string, title: string, maxLength = 160): string {
  if (body === '') return ''
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== '---')
  if (lines.length === 0) return ''

  const firstHeading = /^#\s+(.+)$/.exec(lines[0]!)
  const bodyLines = firstHeading !== null && firstHeading[1]!.trim() === title.trim() ? lines.slice(1) : lines
  const joined = bodyLines
    .join(' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/g, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  return joined.length <= maxLength ? joined : `${joined.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

const PREVIEW_MAX_CHARS = 720
const PREVIEW_MAX_LINES = 14

function cleanPreviewLine(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*+]\s+\[([xX])\]\s+/, '[x] ')
    .replace(/^[-*+]\s+\[\s\]\s+/, '[ ] ')
    .replace(/^[-*+]\s+/, '• ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

function buildPreview(
  body: string,
  title: string,
  maxChars = PREVIEW_MAX_CHARS,
  maxLines = PREVIEW_MAX_LINES,
): string {
  if (body === '') return ''
  const rawLines = body.replace(/\r\n?/g, '\n').split('\n')

  // Drop leading blank lines and any duplicate H1 matching the note title.
  let start = 0
  while (start < rawLines.length && rawLines[start]!.trim() === '') start += 1
  if (start >= rawLines.length) return ''
  const firstHeading = /^#\s+(.+)$/.exec(rawLines[start]!.trim())
  if (firstHeading !== null && firstHeading[1]!.trim() === title.trim()) {
    start += 1
  }

  const out: string[] = []
  let inCodeFence = false
  let prevBlank = true
  let totalChars = 0
  let truncated = false

  for (let i = start; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!
    const trimmed = raw.trim()
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence
      continue
    }
    if (!inCodeFence && (trimmed === '' || /^(?:---|\*\*\*|___)$/.test(trimmed))) {
      if (!prevBlank && out.length > 0) {
        prevBlank = true
      }
      continue
    }

    const cleaned = inCodeFence ? raw.trimEnd() : cleanPreviewLine(trimmed)
    if (cleaned === '') continue

    // Preserve a single blank line between paragraphs when space remains.
    if (prevBlank && out.length > 0) {
      if (out.length >= maxLines || totalChars + 1 >= maxChars) {
        truncated = true
        break
      }
      out.push('')
      totalChars += 1
    }
    prevBlank = false

    if (out.length >= maxLines) {
      truncated = true
      break
    }

    const sepLen = out.length > 0 && out[out.length - 1] !== '' ? 1 : 0
    const remaining = maxChars - totalChars - sepLen
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (cleaned.length > remaining) {
      out.push(`${cleaned.slice(0, Math.max(1, remaining - 1)).trimEnd()}…`)
      return out.join('\n').trim()
    }

    out.push(cleaned)
    totalChars += sepLen + cleaned.length
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (out.length === 0) return ''
  if (truncated) {
    const last = out[out.length - 1]!
    if (!last.endsWith('…')) {
      out[out.length - 1] = `${last.trimEnd()}…`
    }
  }
  return out.join('\n')
}

export function parseNoteMarkdown(rawContent: string, relPath: string): ParsedNoteMarkdown {
  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const fm = extractFrontmatter(cleaned.replace(/\r\n?/g, '\n'))
  const { body, rawRecord } = splitRawRecord(fm.rest)
  const title = deriveFilenameTitle(relPath)
  return {
    title,
    tags: fm.tags,
    ...(fm.extraFields.length > 0 ? { extraFields: fm.extraFields } : {}),
    body,
    ...(rawRecord !== undefined ? { rawRecord } : {}),
    excerpt: buildExcerpt(body, title),
    preview: buildPreview(body, title),
  }
}
