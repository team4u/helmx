/**
 * Pure Markdown heading extractor for `NoteOutlinePopover` (H2–H4).
 *
 * Ignores YAML frontmatter and fenced code blocks, strips simple inline
 * Markdown syntax from display labels, and generates deterministic slug IDs
 * with `-2`, `-3`, ... suffixes for duplicate headings.
 *
 * Pure `.ts` module (Fast Refresh friendly).
 */

export interface MarkdownHeadingItem {
  id: string
  level: 2 | 3 | 4
  text: string
  /** 1-based line number in the source Markdown string. */
  line: number
}

/**
 * Strip simple inline Markdown formatting so heading labels read cleanly in TOC
 * outlines while preserving literal code/text tokens.
 */
function cleanHeadingDisplayText(raw: string): string {
  let text = raw.trim()
  // Images ![alt](url) -> alt, links [label](url) -> label
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // Inline code spans ``code`` / `code` -> code (single pass preserves literal inner backticks)
  text = text.replace(/``(.+?)``|`([^`]+)`/g, (_m, dbl: string | undefined, sgl: string | undefined) => dbl ?? sgl ?? '')
  // Bold + italic, bold, and strikethrough
  text = text.replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])___([^_]+)___(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])__([^_]+)__(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  // Italic emphasis (word-boundary guarded for underscores so snake_case stays intact)
  text = text.replace(/\*([^*]+)\*/g, '$1')
  text = text.replace(/(^|[^\p{L}\p{N}])_([^_]+)_(?=$|[^\p{L}\p{N}])/gu, '$1$2')
  // Unescape simple backslash-escaped punctuation
  text = text.replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Build a deterministic URL/DOM-friendly slug that keeps Unicode letters/digits
 * (including CJK characters) alongside lowercase ASCII alphanumeric tokens.
 */
export function slugifyHeadingText(text: string): string {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return normalized !== '' ? normalized : 'section'
}

/**
 * Compute the 0-based line index immediately after YAML frontmatter (if present
 * at line 0). Returns `0` when there is no valid closing frontmatter fence.
 */
function findFrontmatterEndLine(lines: readonly string[]): number {
  if (lines.length < 2) return 0
  const firstLine = (lines[0] ?? '').replace(/^\uFEFF/, '')
  if (!/^---[ \t]*$/.test(firstLine)) return 0
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
      return i + 1
    }
  }
  return 0
}

/**
 * Extract H2–H4 ATX headings from Markdown, ignoring YAML frontmatter and
 * fenced code blocks (` ``` ` / `~~~`).
 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeadingItem[] {
  if (markdown === '') return []
  const lines = markdown.split(/\r?\n/)
  const startIdx = findFrontmatterEndLine(lines)

  const headings: MarkdownHeadingItem[] = []
  const usedIds = new Set<string>()
  const baseCounts = new Map<string, number>()

  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? ''

    if (activeFenceChar !== null) {
      const closeMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (
        closeMatch !== null &&
        closeMatch[1] !== undefined &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }

    const openMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/)
    if (openMatch !== null && openMatch[1] !== undefined) {
      const fence = openMatch[1]
      const fenceChar = fence[0] as '`' | '~'
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      const rest = line.slice(openMatch[0].length)
      if (fenceChar === '~' || !rest.includes('`')) {
        activeFenceChar = fenceChar
        activeFenceLen = fence.length
        continue
      }
    }

    const headingMatch = line.match(/^[ \t]{0,3}(#{2,4})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/)
    if (headingMatch === null || headingMatch[1] === undefined || headingMatch[2] === undefined) {
      continue
    }

    const level = headingMatch[1].length as 2 | 3 | 4
    const text = cleanHeadingDisplayText(headingMatch[2])
    if (text === '') continue

    const baseSlug = slugifyHeadingText(text)
    let suffix = baseCounts.get(baseSlug) ?? 0
    let id: string
    do {
      suffix += 1
      id = suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`
    } while (usedIds.has(id))
    baseCounts.set(baseSlug, suffix)
    usedIds.add(id)

    headings.push({
      id,
      level,
      text,
      line: i + 1,
    })
  }

  return headings
}
