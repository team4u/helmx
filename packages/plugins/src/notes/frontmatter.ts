/**
 * Deterministic, zero-dependency Markdown YAML frontmatter and trailing
 * `### 原始记录` parser for `builtin:notes`.
 *
 * Guarantees:
 * - Never throws on colons, quotes, brackets, or malformed frontmatter lines;
 * - Supports JSON-escaped double-quoted strings, YAML single-quoted strings,
 *   plain single-line scalars, inline arrays (`["a", "b"]` / `[a, b]`), and
 *   multi-line `- item` lists;
 * - Splits trailing `\n---\n\n### 原始记录\n` into pure Markdown `body` and
 *   optional `rawRecord` (no raw `<details>` HTML).
 *
 * Title source contract (`normalizeNoteTitleSource`): frontmatter `title` is the
 * single source of truth for a note's title. Every Notes write boundary drops the
 * first non-empty body line only when it is an ATX H1 whose text equals that
 * title exactly; anything else is preserved byte-for-byte.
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

function unescapeDoubleQuoted(inner: string): string {
  try {
    const parsed = JSON.parse(`"${inner}"`)
    if (typeof parsed === 'string') return parsed
  } catch {
    // Fall back to deterministic minimal unescape so malformed quotes never crash.
  }
  return inner.replace(/\\(["\\/nrt])/g, (_m, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      case 't':
        return '\t'
      default:
        return ch
    }
  })
}

function parseScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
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
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === '"') {
          quote = null
        }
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
      continue
    }
    if (ch === ',') {
      const val = parseScalar(current)
      if (val !== '') out.push(val)
      current = ''
      continue
    }
    current += ch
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
        .filter((item) => item.length > 0)
    }
  } catch {
    // Non-JSON YAML flow list (e.g. unquoted or single-quoted tags) -> quote-aware parser.
  }
  return splitInlineArrayItems(trimmed.slice(1, -1))
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of values) {
    const cleaned = item.trim()
    if (cleaned === '' || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out
}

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
    ? block
        .map((l) => l.trim())
        .filter((l) => l !== '')
        .join(' ')
    : block.join('\n')
  return { value: value.trim(), lastIndex }
}

function extractFrontmatter(normalizedText: string): FrontmatterData {
  if (!normalizedText.startsWith('---')) {
    return { tags: [], extraFields: [], rest: normalizedText }
  }
  const firstNewline = normalizedText.indexOf('\n')
  if (firstNewline === -1) {
    return { tags: [], extraFields: [], rest: normalizedText }
  }
  if (normalizedText.slice(0, firstNewline).trim() !== '---') {
    return { tags: [], extraFields: [], rest: normalizedText }
  }

  const lines = normalizedText.slice(firstNewline + 1).split('\n')
  let closeLineIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '---' || trimmed === '...') {
      closeLineIndex = i
      break
    }
  }
  if (closeLineIndex === -1) {
    return { tags: [], extraFields: [], rest: normalizedText }
  }

  const fmLines = lines.slice(0, closeLineIndex)
  const rest = lines.slice(closeLineIndex + 1).join('\n')

  let title: string | undefined
  let capturedAt: string | undefined
  const tags: string[] = []
  const extraFields: NoteMetadataField[] = []
  let activeListTarget: { kind: 'tags' } | { kind: 'extra'; field: NoteMetadataField } | undefined

  for (let i = 0; i < fmLines.length; i += 1) {
    const rawLine = fmLines[i]!
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.*)$/.exec(rawLine)
    if (listMatch !== null && activeListTarget !== undefined) {
      const val = parseScalar(listMatch[1]!)
      if (activeListTarget.kind === 'tags') {
        if (val !== '') tags.push(val)
      } else if (val !== '') {
        activeListTarget.field.items ??= []
        activeListTarget.field.items.push(val)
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
      if (key === 'title') {
        if (value !== '') title = value
      } else if (key === 'captured_at' || key === 'capturedat' || key === 'date') {
        if (value !== '' && (key !== 'date' || capturedAt === undefined)) {
          capturedAt = value
        }
      } else {
        extraFields.push({ key: rawKey, value })
      }
      continue
    }

    if (key === 'title') {
      const parsed = parseScalar(rawValue)
      if (parsed !== '') title = parsed
    } else if (key === 'captured_at' || key === 'capturedat' || key === 'date') {
      const parsed = parseScalar(rawValue)
      if (parsed !== '' && (key !== 'date' || capturedAt === undefined)) {
        capturedAt = parsed
      }
    } else if (key === 'tags') {
      if (rawValue === '') {
        activeListTarget = { kind: 'tags' }
      } else {
        tags.push(...parseInlineArray(rawValue))
      }
    } else if (rawValue === '') {
      const field: NoteMetadataField = { key: rawKey }
      // Detect indented nested block if the next meaningful line is indented (not a `- ` list item).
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
          if (nestedIndent === -1) {
            hasList = true
          }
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
        while (nestedLines.length > 0 && nestedLines[nestedLines.length - 1]!.trim() === '') {
          nestedLines.pop()
        }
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

const ATX_H1_LINE_RE = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/

function lineEndIndex(text: string, start: number): number {
  const idx = text.indexOf('\n', start)
  return idx === -1 ? text.length : idx
}

function nextLineStart(text: string, lineEnd: number): number {
  return lineEnd >= text.length ? text.length : lineEnd + 1
}

/**
 * Byte offset of the first line after a closed leading `---` / `...` frontmatter block,
 * or `-1` when the text carries no closed frontmatter. Line splitting mirrors
 * `extractFrontmatter` so both agree on the same boundary (BOM already stripped, CRLF tolerant).
 */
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

/**
 * Enforce the title source contract on content about to be written: when the frontmatter
 * declares a non-empty `title`, remove the first non-empty body line iff it is an ATX H1
 * reading exactly that title (plus the blank lines that immediately follow it). BOM, CRLF,
 * the frontmatter block, every other H1, and any H1 under a missing frontmatter title are
 * preserved byte-for-byte. Pure function: never throws, never rewrites unrelated bytes.
 */
export function normalizeNoteTitleSource(rawContent: string): string {
  if (rawContent === '') return rawContent
  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = bom === '' ? rawContent : rawContent.slice(1)
  const bodyStart = locateFrontmatterBodyStart(text)
  if (bodyStart === -1) return rawContent
  const title = extractFrontmatter(text.replace(/\r\n?/g, '\n')).title?.trim()
  if (title === undefined || title === '') return rawContent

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
  if (lastMatch === undefined) {
    return { body: normalized.trim() }
  }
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
  const slashIdx = relPath.lastIndexOf('/')
  const base = slashIdx === -1 ? relPath : relPath.slice(slashIdx + 1)
  return base.replace(/\.md$/i, '') || relPath
}

function buildExcerpt(body: string, title: string, maxLength = 160): string {
  if (body === '') return ''
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== '---')
  if (lines.length === 0) return ''

  // Drop leading H1 when it duplicates the card title so previews surface actual body text.
  const firstHeading = /^#\s+(.+)$/.exec(lines[0]!)
  const bodyLines =
    firstHeading !== null && firstHeading[1]!.trim() === title.trim()
      ? lines.slice(1)
      : lines

  const joined = bodyLines
    .join(' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/g, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (joined.length <= maxLength) return joined
  return `${joined.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

/**
 * Parse a Vault Markdown note into deterministic metadata, clean Markdown body,
 * optional trailing `rawRecord`, and compact preview excerpt.
 */
export function parseNoteMarkdown(rawContent: string, relPath: string): ParsedNoteMarkdown {
  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const normalized = cleaned.replace(/\r\n?/g, '\n')
  const fm = extractFrontmatter(normalized)
  const { body, rawRecord } = splitRawRecord(fm.rest)
  const title = fm.title ?? deriveFallbackTitle(body, relPath)
  const excerpt = buildExcerpt(body, title)
  return {
    title,
    tags: fm.tags,
    ...(fm.capturedAt !== undefined ? { capturedAt: fm.capturedAt } : {}),
    ...(fm.extraFields.length > 0 ? { extraFields: fm.extraFields } : {}),
    body,
    ...(rawRecord !== undefined ? { rawRecord } : {}),
    excerpt,
  }
}
