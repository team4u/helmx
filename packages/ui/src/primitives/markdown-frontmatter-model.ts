/**
 * Pure YAML frontmatter extraction, structured field parser, and lossless
 * composer for rich-text Markdown previews & editors (`SkillReaderView`,
 * `FilePreviewBody`, `outline-model`, and `builtin:notes`).
 *
 * Guarantees:
 * - Zero React/DOM dependencies (Fast Refresh & SSR safe);
 * - Strict anti-swallow guard: ordinary `---` horizontal rules enclosing prose or
 *   headings return `null`, never swallowing document body content;
 * - Supports UTF-8 BOM (`\uFEFF`), `---` / `...` closing fences, symmetric
 *   quoted scalars (including JSON-escaped strings), block scalars (`>` / `>-` /
 *   `|` / `|-`), inline flow arrays (`[a, b]`), multi-line `- item` lists, and
 *   indented nested YAML blocks without dropping unknown keys.
 */

export type MarkdownFrontmatterField =
  | { key: string; kind: 'scalar'; value: string }
  | { key: string; kind: 'list'; items: string[] }
  | { key: string; kind: 'block'; value: string }

export interface ExtractedMarkdownFrontmatter {
  fields: MarkdownFrontmatterField[]
  body: string
  /** Raw YAML lines between opening `---` and closing `---`/`...` (normalized to `\n`). */
  rawYaml: string
  /** Closing fence token preserved for lossless round-trip. */
  closeFence: '---' | '...'
  /** Whether the original text started with a UTF-8 BOM (`\uFEFF`). */
  hasBom: boolean
  /** Line ending detected from the frontmatter opening fence. */
  lineEnding: '\r\n' | '\n'
  /** 0-indexed closing fence line index in the original text. */
  closeFenceLine: number
}

export interface ComposeMarkdownWithFrontmatterOptions {
  rawYaml: string
  body: string
  closeFence?: '---' | '...'
  hasBom?: boolean
  lineEnding?: '\r\n' | '\n'
  trailingNewline?: boolean
}

const TOP_LEVEL_KEY_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*:(.*)$/
const LIST_ITEM_RE = /^\s*-\s+(.*)$/
const EMPTY_LIST_ITEM_RE = /^\s*-\s*$/

function parseScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return trimmed
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (first === '"' && last === '"') {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      // Fall back to minimal quote/backslash unescape when non-JSON YAML escapes appear.
    }
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (first === "'" && last === "'") {
    return trimmed.slice(1, -1).replace(/''/g, "'")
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
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed
        .filter(
          (item): item is string | number | boolean =>
            item !== null && item !== undefined && typeof item !== 'object',
        )
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0)
    }
  } catch {
    // Non-JSON YAML flow list (e.g. unquoted or single-quoted items) -> quote-aware splitter.
  }
  return splitInlineArrayItems(raw.slice(1, -1))
}

function nextMeaningfulLine(fmLines: readonly string[], startIndex: number): number {
  for (let idx = startIndex; idx < fmLines.length; idx += 1) {
    const trimmed = fmLines[idx]!.trim()
    if (trimmed !== '' && !trimmed.startsWith('#')) return idx
  }
  return -1
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length
}

function parseBlockScalar(
  fmLines: readonly string[],
  keyLineIndex: number,
  marker: string,
): { value: string; lastIndex: number } {
  const block: string[] = []
  let indent = -1
  let lastIndex = keyLineIndex

  for (let j = keyLineIndex + 1; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    if (raw.trim() === '') {
      block.push('')
      continue
    }
    const leading = leadingSpaces(raw)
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

function parseIndentedBlock(
  fmLines: readonly string[],
  keyLineIndex: number,
): { value: string; lastIndex: number } {
  const rawSlice: string[] = []
  let minIndent = Number.POSITIVE_INFINITY
  let lastIndex = keyLineIndex

  for (let j = keyLineIndex + 1; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    if (raw.trim() === '') {
      rawSlice.push('')
      continue
    }
    const leading = leadingSpaces(raw)
    if (leading === 0) break
    minIndent = Math.min(minIndent, leading)
    rawSlice.push(raw)
    lastIndex = j
  }

  while (rawSlice.length > 0 && rawSlice[rawSlice.length - 1]!.trim() === '') {
    rawSlice.pop()
  }
  if (!Number.isFinite(minIndent) || rawSlice.length === 0) {
    return { value: '', lastIndex: keyLineIndex }
  }
  const dedented = rawSlice.map((line) => (line.trim() === '' ? '' : line.slice(minIndent))).join('\n')
  return { value: dedented, lastIndex }
}

function parseSequenceList(
  fmLines: readonly string[],
  firstItemIndex: number,
): { items: string[]; lastIndex: number } {
  const items: string[] = []
  let lastIndex = firstItemIndex - 1

  for (let j = firstItemIndex; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue
    }
    const match = LIST_ITEM_RE.exec(raw)
    if (match !== null) {
      const val = parseScalar(match[1] ?? '')
      if (val !== '') items.push(val)
      lastIndex = j
      continue
    }
    if (EMPTY_LIST_ITEM_RE.test(raw)) {
      lastIndex = j
      continue
    }
    break
  }

  return { items, lastIndex }
}

function parseYamlFieldsStrict(fmLines: readonly string[]): MarkdownFrontmatterField[] | null {
  const hasContent = fmLines.some((line) => line.trim() !== '')
  if (!hasContent) return []

  const fields: MarkdownFrontmatterField[] = []
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    // Top-level keys cannot be indented; stray indented/prose lines invalidate the fence.
    if (leadingSpaces(line) > 0) return null
    const match = TOP_LEVEL_KEY_RE.exec(line)
    if (match === null || match[1] === undefined) return null

    const key = match[1]
    const inline = (match[2] ?? '').trim()

    if (inline === '>' || inline === '>-' || inline === '|' || inline === '|-') {
      const { value, lastIndex } = parseBlockScalar(fmLines, i, inline)
      i = lastIndex
      fields.push(
        value.includes('\n')
          ? { key, kind: 'block', value }
          : { key, kind: 'scalar', value },
      )
      continue
    }

    if (inline === '') {
      const nextIdx = nextMeaningfulLine(fmLines, i + 1)
      if (nextIdx !== -1) {
        const nextLine = fmLines[nextIdx]!
        if (LIST_ITEM_RE.test(nextLine) || EMPTY_LIST_ITEM_RE.test(nextLine)) {
          const { items, lastIndex } = parseSequenceList(fmLines, nextIdx)
          i = lastIndex
          fields.push({ key, kind: 'list', items })
          continue
        }
        if (leadingSpaces(nextLine) > 0) {
          const { value, lastIndex } = parseIndentedBlock(fmLines, i)
          i = lastIndex
          fields.push(
            value.includes('\n')
              ? { key, kind: 'block', value }
              : { key, kind: 'scalar', value },
          )
          continue
        }
      }
      fields.push({ key, kind: 'scalar', value: '' })
      continue
    }

    if (inline.startsWith('[') && inline.endsWith(']')) {
      fields.push({ key, kind: 'list', items: parseInlineArray(inline) })
      continue
    }

    fields.push({ key, kind: 'scalar', value: parseScalar(inline) })
  }

  // Non-whitespace fence body with zero valid fields (e.g. `---\n# Heading\n---`) is ordinary Markdown.
  return fields.length > 0 ? fields : null
}

/**
 * Extract strict YAML frontmatter and body from a Markdown document.
 * Returns `null` when there is no valid frontmatter block so ordinary `---`
 * horizontal rules never swallow document content.
 */
export function extractMarkdownFrontmatter(text: string): ExtractedMarkdownFrontmatter | null {
  if (typeof text !== 'string' || text === '') return null
  const hasBom = text.startsWith('\uFEFF')
  const firstNewlineIdx = text.indexOf('\n')
  const lineEnding: '\r\n' | '\n' = firstNewlineIdx > 0 && text[firstNewlineIdx - 1] === '\r' ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const firstLine = (lines[0] ?? '').replace(/^\uFEFF/, '')
  if (firstLine.trim() !== '---') return null

  const closeFenceLine = lines.findIndex(
    (line, idx) => idx > 0 && (line.trim() === '---' || line.trim() === '...'),
  )
  if (closeFenceLine === -1) return null

  const rawYamlLines = lines.slice(1, closeFenceLine)
  const fields = parseYamlFieldsStrict(rawYamlLines)
  if (fields === null) return null

  const closeFence: '---' | '...' = lines[closeFenceLine]!.trim() === '...' ? '...' : '---'
  const rest = lines.slice(closeFenceLine + 1)
  while (rest.length > 0 && rest[0]!.trim() === '') rest.shift()

  return {
    fields,
    body: rest.join('\n'),
    rawYaml: rawYamlLines.join('\n'),
    closeFence,
    hasBom,
    lineEnding,
    closeFenceLine,
  }
}

/**
 * Re-compose a Markdown document from an optional raw YAML frontmatter block and body.
 * When `rawYaml` is blank/whitespace-only, emits pure standard Markdown (`body`) with zero
 * empty `---\n---` wrapper.
 */
export function composeMarkdownWithFrontmatter(options: ComposeMarkdownWithFrontmatterOptions): string {
  const {
    rawYaml,
    body,
    closeFence = '---',
    hasBom = false,
    lineEnding = '\n',
    trailingNewline = false,
  } = options
  const bom = hasBom ? '\uFEFF' : ''
  const normalizedBody = body.replace(/\r\n?/g, lineEnding)
  const cleanedYaml = rawYaml.replace(/\r\n?/g, '\n').replace(/\n+$/g, '')

  if (cleanedYaml.trim() === '') {
    if (normalizedBody === '') return ''
    return trailingNewline && !normalizedBody.endsWith(lineEnding)
      ? `${bom}${normalizedBody}${lineEnding}`
      : `${bom}${normalizedBody}`
  }

  const normalizedYaml = cleanedYaml.replace(/\n/g, lineEnding)
  const fenceBlock = `${bom}---${lineEnding}${normalizedYaml}${lineEnding}${closeFence}`
  if (normalizedBody === '') {
    return trailingNewline ? `${fenceBlock}${lineEnding}` : fenceBlock
  }
  const joined = `${fenceBlock}${lineEnding}${lineEnding}${normalizedBody}`
  return trailingNewline && !joined.endsWith(lineEnding) ? `${joined}${lineEnding}` : joined
}
