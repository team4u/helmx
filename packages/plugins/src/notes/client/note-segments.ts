/**
 * Pure, zero-dependency, lossless 3-segment splitter & joiner for `builtin:notes` Markdown files.
 *
 * Splits a raw note into:
 * 1. `frontmatterPrefix`: YAML frontmatter block (`--- ... ---` or `--- ... ...`) plus its
 *    exact trailing separator newlines before the body;
 * 2. `body`: the editable Markdown body;
 * 3. `rawRecordSuffix`: optional trailing `\n---\n\n### 原始记录\n...` section (and its
 *    leading separator newlines) preserved verbatim outside the WYSIWYG body.
 *
 * Invariants:
 * - Matches `packages/plugins/src/notes/frontmatter.ts` frontmatter & `### 原始记录` semantics;
 * - Guarantees `joinNoteSegments(splitNoteSegments(raw)) === raw` when unchanged (BOM, CRLF/LF,
 *   YAML comments, custom fields, unclosed frontmatter, multiple `---`, trailing raw record);
 * - Never glues edited body text onto a closing `---` or `--- ### 原始记录` divider.
 */

export interface NoteSegments {
  bom: boolean
  eol: '\n' | '\r\n'
  frontmatterPrefix: string
  hasUnclosedFrontmatter: boolean
  hasFrontmatterTitle: boolean
  frontmatterTitle?: string
  frontmatterTags: string[]
  body: string
  rawRecordSuffix: string
  rawRecord?: string
}

const RAW_RECORD_SPLIT_RE = /(?:^|\n)---[ \t]*\n{1,2}###[ \t]+原始记录[ \t]*(?:\n|$)/g
const LEADING_H1_RE = /^[ ]{0,3}#[ \t]+\S/

function unescapeDoubleQuoted(inner: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${inner}"`)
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
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .join(' ')
    : block.join('\n')
  return { value: value.trim(), lastIndex }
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

function parseInlineTags(raw: string): string[] {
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

function dedupeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    const clean = raw.trim()
    if (clean === '' || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

interface TitleLocation {
  startLine: number
  endLine: number
  value: string
}

interface TagsLocation {
  startLine: number
  endLine: number
  values: string[]
}

/**
 * Walks top-level YAML keys inside `fmLines` using the exact same rules as `frontmatter.ts`
 * so indented nested objects, list items, and `#` comments are never mistaken for top-level keys.
 */
function findFrontmatterKeys(fmLines: readonly string[]): {
  title?: TitleLocation
  tags?: TagsLocation
} {
  let title: TitleLocation | undefined
  let tags: TagsLocation | undefined
  let activeListKind: 'tags' | 'other' | null = null

  for (let i = 0; i < fmLines.length; i += 1) {
    const rawLine = fmLines[i]!
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue

    const listMatch = /^\s*-\s+(.*)$/.exec(rawLine)
    if (listMatch !== null && activeListKind !== null) {
      if (activeListKind === 'tags' && tags !== undefined) {
        const val = parseScalar(listMatch[1]!)
        if (val !== '') tags.values.push(val)
        tags.endLine = i
      }
      continue
    }

    activeListKind = null
    // Only consider top-level keys (zero leading indentation).
    if (rawLine.length !== rawLine.trimStart().length) continue

    const kvMatch = /^([A-Za-z0-9_.-]+)\s*:(.*)$/.exec(trimmed)
    if (kvMatch === null) continue
    const key = kvMatch[1]!.toLowerCase()
    const rawValue = kvMatch[2]!.trim()

    if (rawValue === '>' || rawValue === '>-' || rawValue === '|' || rawValue === '|-') {
      const { value, lastIndex } = parseBlockScalarLines(fmLines, i, rawValue)
      if (key === 'title') {
        title = { startLine: i, endLine: lastIndex, value }
      }
      i = lastIndex
      continue
    }

    if (key === 'title') {
      title = { startLine: i, endLine: i, value: parseScalar(rawValue) }
      continue
    }

    if (key === 'tags') {
      if (rawValue === '') {
        tags = { startLine: i, endLine: i, values: [] }
        activeListKind = 'tags'
      } else {
        tags = { startLine: i, endLine: i, values: parseInlineTags(rawValue) }
      }
      continue
    }

    if (rawValue === '') {
      // Skip indented nested block or mark list mode, mirroring frontmatter.ts.
      let hasList = false
      let nestedIndent = -1
      let nestedLast = i
      for (let j = i + 1; j < fmLines.length; j += 1) {
        const nextRaw = fmLines[j]!
        const nextTrimmed = nextRaw.trim()
        if (nextTrimmed === '' || nextTrimmed.startsWith('#')) continue
        if (/^\s*-\s+(.*)$/.test(nextRaw)) {
          if (nestedIndent === -1) hasList = true
          break
        }
        const leading = nextRaw.length - nextRaw.trimStart().length
        if (leading === 0) break
        if (nestedIndent === -1) nestedIndent = leading
        nestedLast = j
      }
      if (hasList) {
        activeListKind = 'other'
      } else if (nestedLast > i) {
        i = nestedLast
      }
    }
  }

  if (tags !== undefined) {
    tags = { ...tags, values: dedupeTags(tags.values) }
  }
  return {
    ...(title !== undefined ? { title } : {}),
    ...(tags !== undefined ? { tags } : {}),
  }
}

interface FrontmatterSplit {
  frontmatterPrefix: string
  hasUnclosedFrontmatter: boolean
  hasFrontmatterTitle: boolean
  frontmatterTitle?: string
  frontmatterTags: string[]
  rest: string
}

function splitFrontmatterPrefix(normalizedText: string): FrontmatterSplit {
  if (!normalizedText.startsWith('---')) {
    return {
      frontmatterPrefix: '',
      hasUnclosedFrontmatter: false,
      hasFrontmatterTitle: false,
      frontmatterTags: [],
      rest: normalizedText,
    }
  }

  const firstNewline = normalizedText.indexOf('\n')
  if (firstNewline === -1) {
    return {
      frontmatterPrefix: '',
      hasUnclosedFrontmatter: false,
      hasFrontmatterTitle: false,
      frontmatterTags: [],
      rest: normalizedText,
    }
  }

  if (normalizedText.slice(0, firstNewline).trim() !== '---') {
    return {
      frontmatterPrefix: '',
      hasUnclosedFrontmatter: false,
      hasFrontmatterTitle: false,
      frontmatterTags: [],
      rest: normalizedText,
    }
  }

  const afterOpening = normalizedText.slice(firstNewline + 1)
  const lines = afterOpening.split('\n')
  let closeLineIndex = -1
  let closeLineEndOffset = firstNewline + 1

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (trimmed === '---' || trimmed === '...') {
      closeLineIndex = i
      closeLineEndOffset += line.length
      break
    }
    closeLineEndOffset += line.length + 1
  }

  if (closeLineIndex === -1) {
    return {
      frontmatterPrefix: '',
      hasUnclosedFrontmatter: true,
      hasFrontmatterTitle: false,
      frontmatterTags: [],
      rest: normalizedText,
    }
  }

  // Include any immediately following separator newlines in `frontmatterPrefix` so `body`
  // begins cleanly on the first content line without spurious leading blank lines.
  let prefixEnd = closeLineEndOffset
  while (prefixEnd < normalizedText.length && normalizedText[prefixEnd] === '\n') {
    prefixEnd += 1
  }

  const fmLines = lines.slice(0, closeLineIndex)
  const keys = findFrontmatterKeys(fmLines)

  return {
    frontmatterPrefix: normalizedText.slice(0, prefixEnd),
    hasUnclosedFrontmatter: false,
    hasFrontmatterTitle: keys.title !== undefined,
    ...(keys.title !== undefined ? { frontmatterTitle: keys.title.value } : {}),
    frontmatterTags: keys.tags?.values ?? [],
    rest: normalizedText.slice(prefixEnd),
  }
}

function splitTrailingRawRecord(rest: string): {
  body: string
  rawRecordSuffix: string
  rawRecord?: string
} {
  let lastMatch: { index: number; length: number } | undefined
  RAW_RECORD_SPLIT_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = RAW_RECORD_SPLIT_RE.exec(rest)) !== null) {
    lastMatch = { index: match.index, length: match[0].length }
  }

  if (lastMatch === undefined) {
    return { body: rest, rawRecordSuffix: '' }
  }

  // Pull every immediately preceding newline into `rawRecordSuffix` so `body` has no
  // redundant trailing blank lines while `body + rawRecordSuffix === rest` stays exact.
  let suffixStart = lastMatch.index
  while (suffixStart > 0 && rest[suffixStart - 1] === '\n') {
    suffixStart -= 1
  }

  const body = rest.slice(0, suffixStart)
  const rawRecordSuffix = rest.slice(suffixStart)
  const rawRecordTrimmed = rest.slice(lastMatch.index + lastMatch.length).trim()

  return {
    body,
    rawRecordSuffix,
    ...(rawRecordTrimmed !== '' ? { rawRecord: rawRecordTrimmed } : {}),
  }
}

/**
 * Losslessly splits raw Markdown note content into frontmatter prefix, editable body,
 * and optional trailing `### 原始记录` suffix.
 */
export function splitNoteSegments(rawContent: string): NoteSegments {
  const bom = rawContent.startsWith('\uFEFF')
  const withoutBom = bom ? rawContent.slice(1) : rawContent
  const eol: '\n' | '\r\n' = withoutBom.includes('\r\n') ? '\r\n' : '\n'
  const normalized = eol === '\r\n' ? withoutBom.replace(/\r\n/g, '\n') : withoutBom

  const fm = splitFrontmatterPrefix(normalized)
  const tail = fm.hasUnclosedFrontmatter
    ? { body: fm.rest, rawRecordSuffix: '' }
    : splitTrailingRawRecord(fm.rest)

  return {
    bom,
    eol,
    frontmatterPrefix: fm.frontmatterPrefix,
    hasUnclosedFrontmatter: fm.hasUnclosedFrontmatter,
    hasFrontmatterTitle: fm.hasFrontmatterTitle,
    ...(fm.frontmatterTitle !== undefined ? { frontmatterTitle: fm.frontmatterTitle } : {}),
    frontmatterTags: fm.frontmatterTags,
    body: tail.body,
    rawRecordSuffix: tail.rawRecordSuffix,
    ...(tail.rawRecord !== undefined ? { rawRecord: tail.rawRecord } : {}),
  }
}

/**
 * Reassembles a 3-segment note back into a full Markdown string:
 * - Guaranteed `joinNoteSegments(splitNoteSegments(raw)) === raw` when unchanged;
 * - Guarantees clean separation between edited `body` and adjacent `frontmatterPrefix` /
 *   `rawRecordSuffix` so `---` dividers can never be glued onto body text or turned into
 *   a Setext H2 heading.
 */
export function joinNoteSegments(parts: Pick<NoteSegments, 'bom' | 'eol' | 'frontmatterPrefix' | 'body' | 'rawRecordSuffix'>): string {
  const prefix = parts.frontmatterPrefix.replace(/\r\n/g, '\n')
  const body = parts.body.replace(/\r\n/g, '\n')
  const suffix = parts.rawRecordSuffix.replace(/\r\n/g, '\n')

  let combined = prefix

  if (body !== '') {
    if (combined !== '' && !combined.endsWith('\n')) {
      combined += '\n\n'
    }
    if (suffix === '') {
      combined += body
    } else if (!suffix.startsWith('\n')) {
      // Suffix starts directly with `---` (e.g. body was originally empty): always insert a blank line.
      combined += `${body.replace(/\n+$/, '')}\n\n${suffix}`
    } else if (body.endsWith('\n')) {
      // Edited body carries trailing newline(s); normalize boundary to avoid runaway blank lines or Setext H2.
      const trimmedBody = body.replace(/\n+$/, '')
      const cleanSuffix = suffix.startsWith('\n\n') ? suffix : `\n\n${suffix.replace(/^\n+/, '')}`
      combined += `${trimmedBody}${cleanSuffix}`
    } else {
      combined += `${body}${suffix}`
    }
  } else if (suffix !== '') {
    if (combined !== '' && !combined.endsWith('\n') && !suffix.startsWith('\n')) {
      combined += '\n\n'
    }
    combined += suffix
  }

  const withEol = parts.eol === '\r\n' ? combined.replace(/\n/g, '\r\n') : combined
  return parts.bom ? `\uFEFF${withEol}` : withEol
}

interface ParsedFrontmatterBlock {
  eol: '\n' | '\r\n'
  openingPrefix: string
  fmLines: string[]
  closingAndTail: string[]
}

function parseFrontmatterBlockForEdit(frontmatterPrefix: string): ParsedFrontmatterBlock | null {
  if (frontmatterPrefix === '') return null
  const eol: '\n' | '\r\n' = frontmatterPrefix.includes('\r\n') ? '\r\n' : '\n'
  const normalized = eol === '\r\n' ? frontmatterPrefix.replace(/\r\n/g, '\n') : frontmatterPrefix
  if (!normalized.startsWith('---')) return null
  const firstNewline = normalized.indexOf('\n')
  if (firstNewline === -1 || normalized.slice(0, firstNewline).trim() !== '---') return null
  const lines = normalized.slice(firstNewline + 1).split('\n')
  const closeLineIndex = lines.findIndex((line) => {
    const trimmed = line.trim()
    return trimmed === '---' || trimmed === '...'
  })
  if (closeLineIndex === -1) return null
  return {
    eol,
    openingPrefix: normalized.slice(0, firstNewline + 1),
    fmLines: lines.slice(0, closeLineIndex),
    closingAndTail: lines.slice(closeLineIndex),
  }
}

function rebuildFrontmatterBlock(
  block: ParsedFrontmatterBlock,
  nextFmLines: readonly string[],
): string {
  const rebuilt = `${block.openingPrefix}${[...nextFmLines, ...block.closingAndTail].join('\n')}`
  return block.eol === '\r\n' ? rebuilt.replace(/\n/g, '\r\n') : rebuilt
}

/**
 * Updates the top-level `title:` entry inside `frontmatterPrefix` in-place using JSON
 * double-quoted escaping (`title: ${JSON.stringify(nextTitle)}`), leaving every other
 * YAML line, comment, delimiter, and trailing newline byte-for-byte verbatim.
 * No-ops when `frontmatterPrefix` has no existing `title:` key.
 */
export function updateFrontmatterTitle(frontmatterPrefix: string, nextTitle: string): string {
  const block = parseFrontmatterBlockForEdit(frontmatterPrefix)
  if (block === null) return frontmatterPrefix
  const titleLoc = findFrontmatterKeys(block.fmLines).title
  if (titleLoc === undefined) return frontmatterPrefix
  const updatedFmLines = [
    ...block.fmLines.slice(0, titleLoc.startLine),
    `title: ${JSON.stringify(nextTitle)}`,
    ...block.fmLines.slice(titleLoc.endLine + 1),
  ]
  return rebuildFrontmatterBlock(block, updatedFmLines)
}

/**
 * Updates `title:` inside an existing frontmatter block, inserts `title:` if the
 * frontmatter block has none, or prepends a minimal YAML frontmatter block when none
 * existed yet (matching `eol`).
 */
export function upsertFrontmatterTitle(
  frontmatterPrefix: string,
  nextTitle: string,
  eol: '\n' | '\r\n' = '\n',
): string {
  if (frontmatterPrefix === '') {
    const raw = `---\ntitle: ${JSON.stringify(nextTitle)}\n---\n\n`
    return eol === '\r\n' ? raw.replace(/\n/g, '\r\n') : raw
  }
  const block = parseFrontmatterBlockForEdit(frontmatterPrefix)
  if (block === null) return frontmatterPrefix
  const titleLoc = findFrontmatterKeys(block.fmLines).title
  const nextLine = `title: ${JSON.stringify(nextTitle)}`
  const updatedFmLines =
    titleLoc !== undefined
      ? [...block.fmLines.slice(0, titleLoc.startLine), nextLine, ...block.fmLines.slice(titleLoc.endLine + 1)]
      : [nextLine, ...block.fmLines]
  return rebuildFrontmatterBlock(block, updatedFmLines)
}

/**
 * Updates, inserts, or removes top-level `tags:` inside `frontmatterPrefix` while
 * preserving every other YAML line, comment, and delimiter byte-for-byte.
 */
export function upsertFrontmatterTags(
  frontmatterPrefix: string,
  nextTags: readonly string[],
  eol: '\n' | '\r\n' = '\n',
): string {
  const cleanTags = dedupeTags(nextTags)
  if (frontmatterPrefix === '') {
    if (cleanTags.length === 0) return ''
    const raw = `---\ntags: ${JSON.stringify(cleanTags)}\n---\n\n`
    return eol === '\r\n' ? raw.replace(/\n/g, '\r\n') : raw
  }
  const block = parseFrontmatterBlockForEdit(frontmatterPrefix)
  if (block === null) return frontmatterPrefix
  const { title: titleLoc, tags: tagsLoc } = findFrontmatterKeys(block.fmLines)
  const nextLine = `tags: ${JSON.stringify(cleanTags)}`

  let updatedFmLines: string[]
  if (tagsLoc !== undefined) {
    updatedFmLines =
      cleanTags.length > 0
        ? [...block.fmLines.slice(0, tagsLoc.startLine), nextLine, ...block.fmLines.slice(tagsLoc.endLine + 1)]
        : [...block.fmLines.slice(0, tagsLoc.startLine), ...block.fmLines.slice(tagsLoc.endLine + 1)]
  } else if (cleanTags.length > 0) {
    const insertAt = titleLoc !== undefined ? titleLoc.endLine + 1 : 0
    updatedFmLines = [...block.fmLines.slice(0, insertAt), nextLine, ...block.fmLines.slice(insertAt)]
  } else {
    return frontmatterPrefix
  }

  return rebuildFrontmatterBlock(block, updatedFmLines)
}

/**
 * Produces clean, ready-to-paste full Markdown text for a note:
 * - For notes with YAML frontmatter, strips YAML metadata clutter and promotes
 *   a non-empty frontmatter `title` to `# Title` when the body doesn't already
 *   begin with an ATX H1, preserving the body and optional trailing `### 原始记录`;
 * - For plain notes without frontmatter (or unclosed YAML), returns the raw content verbatim.
 */
export function buildCopyableNoteMarkdown(rawContent: string, fallbackTitle?: string): string {
  const segs = splitNoteSegments(rawContent)
  if (segs.hasUnclosedFrontmatter || segs.frontmatterPrefix === '') {
    return rawContent
  }
  const bodyPart = joinNoteSegments({
    bom: false,
    eol: '\n',
    frontmatterPrefix: '',
    body: segs.body,
    rawRecordSuffix: segs.rawRecordSuffix,
  })
  const firstNonEmpty = segs.body.split('\n').find((line) => line.trim() !== '')
  const bodyStartsWithH1 = firstNonEmpty !== undefined && LEADING_H1_RE.test(firstNonEmpty.replace(/\r$/, ''))
  const title = segs.frontmatterTitle?.trim() ?? ''
  if (title !== '' && !bodyStartsWithH1) {
    return bodyPart.trim() === '' ? `# ${title}` : `# ${title}\n\n${bodyPart}`
  }
  if (bodyPart !== '') return bodyPart
  const cleanFallback = fallbackTitle?.trim() ?? ''
  return cleanFallback !== '' ? `# ${cleanFallback}` : ''
}
