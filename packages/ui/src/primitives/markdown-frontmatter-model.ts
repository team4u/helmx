/**
 * Pure YAML frontmatter extraction, structured field parser, and lossless composer.
 * Strict anti-swallow guard ensures ordinary `---` horizontal rules never swallow body prose.
 */
export type MarkdownFrontmatterField =
  | { key: string; kind: 'scalar'; value: string }
  | { key: string; kind: 'list'; items: string[] }
  | { key: string; kind: 'block'; value: string }

export interface ExtractedMarkdownFrontmatter {
  fields: MarkdownFrontmatterField[]
  body: string
  rawYaml: string
  closeFence: '---' | '...'
  hasBom: boolean
  lineEnding: '\r\n' | '\n'
  closeFenceLine: number
  bodyLineOffset: number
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
const BLOCK_SCALAR_MARKERS = new Set(['>', '>-', '|', '|-'])
const leadingSpaces = (line: string): number => line.length - line.trimStart().length

function parseScalar(raw: string): string {
  const s = raw.trim()
  if (s.length < 2) return s
  const first = s[0]
  const last = s[s.length - 1]
  if (first === '"' && last === '"') {
    try {
      const parsed: unknown = JSON.parse(s)
      if (typeof parsed === 'string') return parsed
    } catch { /* Fall back to minimal YAML escape handling. */ }
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return first === "'" && last === "'" ? s.slice(1, -1).replace(/''/g, "'") : s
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
        if (inner[i + 1] === "'") { current += "'"; i += 1 }
        else quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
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
        .filter((x): x is string | number | boolean => x !== null && x !== undefined && typeof x !== 'object')
        .map((x) => String(x).trim())
        .filter((x) => x.length > 0)
    }
  } catch { /* Non-JSON flow list -> quote-aware splitter. */ }
  return splitInlineArrayItems(raw.slice(1, -1))
}

function parseIndentedLines(
  fmLines: readonly string[],
  keyLineIndex: number,
  mode: 'first-indent' | 'min-indent',
): { lines: string[]; lastIndex: number } {
  const collected: string[] = []
  let indent = mode === 'first-indent' ? -1 : Number.POSITIVE_INFINITY
  let lastIndex = keyLineIndex
  for (let j = keyLineIndex + 1; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    if (raw.trim() === '') { collected.push(''); continue }
    const leading = leadingSpaces(raw)
    if (leading === 0) break
    if (mode === 'first-indent') {
      if (indent === -1) indent = leading
      if (leading < indent) break
      collected.push(raw.slice(indent))
    } else {
      indent = Math.min(indent, leading)
      collected.push(raw)
    }
    lastIndex = j
  }
  while (collected.length > 0 && collected[collected.length - 1]!.trim() === '') collected.pop()
  if (mode === 'min-indent') {
    if (!Number.isFinite(indent) || collected.length === 0) return { lines: [], lastIndex: keyLineIndex }
    return { lines: collected.map((l) => (l.trim() === '' ? '' : l.slice(indent))), lastIndex }
  }
  return { lines: collected, lastIndex }
}

function parseSequenceList(fmLines: readonly string[], startIdx: number): { items: string[]; lastIndex: number } {
  const items: string[] = []
  let lastIndex = startIdx - 1
  for (let j = startIdx; j < fmLines.length; j += 1) {
    const raw = fmLines[j]!
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const match = LIST_ITEM_RE.exec(raw)
    if (match !== null) {
      const val = parseScalar(match[1] ?? '')
      if (val !== '') items.push(val)
      lastIndex = j
    } else if (EMPTY_LIST_ITEM_RE.test(raw)) {
      lastIndex = j
    } else {
      break
    }
  }
  return { items, lastIndex }
}

function parseYamlFieldsStrict(fmLines: readonly string[]): MarkdownFrontmatterField[] | null {
  if (!fmLines.some((l) => l.trim() !== '')) return []
  const fields: MarkdownFrontmatterField[] = []
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (leadingSpaces(line) > 0) return null
    const match = TOP_LEVEL_KEY_RE.exec(line)
    if (match === null || match[1] === undefined) return null

    const key = match[1]
    const inline = (match[2] ?? '').trim()
    if (BLOCK_SCALAR_MARKERS.has(inline)) {
      const { lines, lastIndex } = parseIndentedLines(fmLines, i, 'first-indent')
      i = lastIndex
      const value = (inline.startsWith('>')
        ? lines.map((l) => l.trim()).filter((l) => l !== '').join(' ')
        : lines.join('\n')).trim()
      fields.push({ key, kind: value.includes('\n') ? 'block' : 'scalar', value })
    } else if (inline === '') {
      const nextIdx = fmLines.findIndex((l, idx) => idx > i && l.trim() !== '' && !l.trim().startsWith('#'))
      const nextLine = nextIdx !== -1 ? fmLines[nextIdx]! : ''
      if (nextIdx !== -1 && (LIST_ITEM_RE.test(nextLine) || EMPTY_LIST_ITEM_RE.test(nextLine))) {
        const { items, lastIndex } = parseSequenceList(fmLines, nextIdx)
        i = lastIndex
        fields.push({ key, kind: 'list', items })
      } else if (nextIdx !== -1 && leadingSpaces(nextLine) > 0) {
        const { lines, lastIndex } = parseIndentedLines(fmLines, i, 'min-indent')
        i = lastIndex
        const value = lines.join('\n')
        fields.push({ key, kind: value.includes('\n') ? 'block' : 'scalar', value })
      } else {
        fields.push({ key, kind: 'scalar', value: '' })
      }
    } else if (inline.startsWith('[') && inline.endsWith(']')) {
      fields.push({ key, kind: 'list', items: parseInlineArray(inline) })
    } else {
      fields.push({ key, kind: 'scalar', value: parseScalar(inline) })
    }
  }
  return fields.length > 0 ? fields : null
}

export function extractMarkdownFrontmatter(text: string): ExtractedMarkdownFrontmatter | null {
  if (typeof text !== 'string' || text === '') return null
  const hasBom = text.startsWith('\uFEFF')
  const firstNl = text.indexOf('\n')
  const lineEnding: '\r\n' | '\n' = firstNl > 0 && text[firstNl - 1] === '\r' ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  if ((lines[0] ?? '').replace(/^\uFEFF/, '').trim() !== '---') return null

  const closeFenceLine = lines.findIndex((l, idx) => idx > 0 && (l.trim() === '---' || l.trim() === '...'))
  if (closeFenceLine === -1) return null
  const rawYamlLines = lines.slice(1, closeFenceLine)
  const fields = parseYamlFieldsStrict(rawYamlLines)
  if (fields === null) return null

  let bodyLineOffset = closeFenceLine + 1
  while (bodyLineOffset < lines.length && lines[bodyLineOffset]!.trim() === '') bodyLineOffset += 1
  return {
    fields,
    body: lines.slice(bodyLineOffset).join('\n'),
    bodyLineOffset,
    rawYaml: rawYamlLines.join('\n'),
    closeFence: lines[closeFenceLine]!.trim() === '...' ? '...' : '---',
    hasBom,
    lineEnding,
    closeFenceLine,
  }
}

export function composeMarkdownWithFrontmatter(options: ComposeMarkdownWithFrontmatterOptions): string {
  const { rawYaml, body, closeFence = '---', hasBom = false, lineEnding = '\n', trailingNewline = false } = options
  const bom = hasBom ? '\uFEFF' : ''
  const normBody = body.replace(/\r\n?/g, lineEnding)
  const cleanedYaml = rawYaml.replace(/\r\n?/g, '\n').replace(/\n+$/g, '')

  if (cleanedYaml.trim() === '') {
    if (normBody === '') return ''
    return trailingNewline && !normBody.endsWith(lineEnding) ? `${bom}${normBody}${lineEnding}` : `${bom}${normBody}`
  }

  const fenceBlock = `${bom}---${lineEnding}${cleanedYaml.replace(/\n/g, lineEnding)}${lineEnding}${closeFence}`
  if (normBody === '') return trailingNewline ? `${fenceBlock}${lineEnding}` : fenceBlock
  const joined = `${fenceBlock}${lineEnding}${lineEnding}${normBody}`
  return trailingNewline && !joined.endsWith(lineEnding) ? `${joined}${lineEnding}` : joined
}
