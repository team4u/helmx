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
 */

export interface ParsedNoteMarkdown {
  title: string
  tags: string[]
  capturedAt?: string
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
  rest: string
}

function extractFrontmatter(normalizedText: string): FrontmatterData {
  if (!normalizedText.startsWith('---')) {
    return { tags: [], rest: normalizedText }
  }
  const firstNewline = normalizedText.indexOf('\n')
  if (firstNewline === -1) {
    return { tags: [], rest: normalizedText }
  }
  if (normalizedText.slice(0, firstNewline).trim() !== '---') {
    return { tags: [], rest: normalizedText }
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
    return { tags: [], rest: normalizedText }
  }

  const fmLines = lines.slice(0, closeLineIndex)
  const rest = lines.slice(closeLineIndex + 1).join('\n')

  let title: string | undefined
  let capturedAt: string | undefined
  const tags: string[] = []
  let activeListKey: string | undefined

  for (const rawLine of fmLines) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.*)$/.exec(rawLine)
    if (listMatch !== null && activeListKey !== undefined) {
      if (activeListKey === 'tags') {
        const val = parseScalar(listMatch[1]!)
        if (val !== '') tags.push(val)
      }
      continue
    }

    activeListKey = undefined
    const kvMatch = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed)
    if (kvMatch === null) continue
    const key = kvMatch[1]!.toLowerCase()
    const rawValue = kvMatch[2]!.trim()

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
        activeListKey = 'tags'
      } else {
        tags.push(...parseInlineArray(rawValue))
      }
    }
  }

  return {
    ...(title !== undefined ? { title } : {}),
    tags: dedupeStrings(tags),
    ...(capturedAt !== undefined ? { capturedAt } : {}),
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
    body,
    ...(rawRecord !== undefined ? { rawRecord } : {}),
    excerpt,
  }
}
