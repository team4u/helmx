/**
 * Deterministic, zero-dependency Markdown YAML frontmatter and trailing
 * `### 原始记录` parser for `builtin:notes`.
 */
import type { NoteMetadataField } from './contracts.js'

export interface ParsedNoteMarkdown {
  title: string
  tags: string[]
  capturedAt?: string
  extraFields?: NoteMetadataField[]
  body: string
  rawRecord?: string
  excerpt: string
}

const RAW_RECORD_SPLIT_RE = /(?:^|\n)---[ \t]*\n{1,2}###[ \t]+原始记录[ \t]*(?:\n|$)/g
const ATX_H1_LINE_RE = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/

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
  title?: string
  tags: string[]
  capturedAt?: string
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

  let title: string | undefined
  let capturedAt: string | undefined
  const tags: string[] = []
  const extraFields: NoteMetadataField[] = []
  let activeListTarget: { kind: 'tags' } | { kind: 'extra'; field: NoteMetadataField } | undefined

  const assignScalarField = (key: string, rawKey: string, value: string): void => {
    if (key === 'title') {
      if (value !== '') title = value
    } else if (key === 'captured_at' || key === 'capturedat' || key === 'date') {
      if (value !== '' && (key !== 'date' || capturedAt === undefined)) capturedAt = value
    } else {
      extraFields.push({ key: rawKey, value })
    }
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
    } else if (key === 'title' || key === 'captured_at' || key === 'capturedat' || key === 'date') {
      assignScalarField(key, rawKey, parseScalar(rawValue))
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
    ...(title !== undefined ? { title } : {}),
    tags: dedupeStrings(tags),
    ...(capturedAt !== undefined ? { capturedAt } : {}),
    extraFields,
    rest,
  }
}

const lineEndIndex = (text: string, start: number): number => {
  const idx = text.indexOf('\n', start)
  return idx === -1 ? text.length : idx
}

const nextLineStart = (text: string, lineEnd: number): number =>
  lineEnd >= text.length ? text.length : lineEnd + 1

function locateFrontmatterBodyStart(text: string): number {
  if (!text.startsWith('---')) return -1
  const firstLineEnd = lineEndIndex(text, 0)
  if (text.slice(0, firstLineEnd).trim() !== '---') return -1
  let cursor = nextLineStart(text, firstLineEnd)
  while (cursor < text.length) {
    const lineEnd = lineEndIndex(text, cursor)
    const trimmed = text.slice(cursor, lineEnd).trim()
    if (trimmed === '---' || trimmed === '...') return nextLineStart(text, lineEnd)
    if (lineEnd >= text.length) break
    cursor = nextLineStart(text, lineEnd)
  }
  return -1
}

function skipBlankLines(text: string, start: number): number {
  let cursor = start
  while (cursor < text.length) {
    const lineEnd = lineEndIndex(text, cursor)
    if (text.slice(cursor, lineEnd).trim() !== '') return cursor
    if (lineEnd >= text.length) return text.length
    cursor = nextLineStart(text, lineEnd)
  }
  return cursor
}

export function normalizeNoteTitleSource(rawContent: string): string {
  if (rawContent === '') return rawContent
  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = bom === '' ? rawContent : rawContent.slice(1)
  const bodyStart = locateFrontmatterBodyStart(text)
  if (bodyStart === -1) return rawContent
  const title = extractFrontmatter(text.replace(/\r\n?/g, '\n')).title?.trim()
  if (!title) return rawContent

  let cursor = bodyStart
  while (cursor < text.length) {
    const lineEnd = lineEndIndex(text, cursor)
    const line = text.slice(cursor, lineEnd)
    if (line.trim() === '') {
      if (lineEnd >= text.length) return rawContent
      cursor = nextLineStart(text, lineEnd)
      continue
    }
    const match = ATX_H1_LINE_RE.exec(line.replace(/\r$/, ''))
    if (match === null || match[1]!.trim() !== title) return rawContent
    return bom + text.slice(0, cursor) + text.slice(skipBlankLines(text, nextLineStart(text, lineEnd)))
  }
  return rawContent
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

function deriveFallbackTitle(body: string, relPath: string): string {
  const headingMatch = /^#\s+(.+)$/m.exec(body)
  if (headingMatch !== null) {
    const heading = headingMatch[1]!.trim().replace(/\s+#+\s*$/, '').trim()
    if (heading !== '') return heading
  }
  const base = relPath.slice(relPath.lastIndexOf('/') + 1)
  return base.replace(/\.md$/i, '') || relPath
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

export function parseNoteMarkdown(rawContent: string, relPath: string): ParsedNoteMarkdown {
  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const fm = extractFrontmatter(cleaned.replace(/\r\n?/g, '\n'))
  const { body, rawRecord } = splitRawRecord(fm.rest)
  const title = fm.title ?? deriveFallbackTitle(body, relPath)
  return {
    title,
    tags: fm.tags,
    ...(fm.capturedAt !== undefined ? { capturedAt: fm.capturedAt } : {}),
    ...(fm.extraFields.length > 0 ? { extraFields: fm.extraFields } : {}),
    body,
    ...(rawRecord !== undefined ? { rawRecord } : {}),
    excerpt: buildExcerpt(body, title),
  }
}
