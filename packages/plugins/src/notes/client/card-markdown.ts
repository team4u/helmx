/**
 * Lightweight, zero-dependency, non-interactive Markdown block & inline parser
 * for `builtin:notes` stream card previews (`NoteCardPreview`).
 *
 * Intentionally emits pure presentation AST nodes (no links/buttons/focusable
 * controls, no plugin-specific code block special cases) so 30+ list cards stay
 * fast, preserve roving keyboard navigation, and allow natural text selection.
 */

export type CardTableAlignment = 'left' | 'center' | 'right'
export type CardAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'

export type CardBlockNode =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | { readonly kind: 'blockquote'; readonly alertKind?: CardAlertKind; readonly lines: readonly string[] }
  | {
      readonly kind: 'list'
      readonly ordered: boolean
      readonly items: ReadonlyArray<{ readonly text: string; readonly checked?: boolean }>
    }
  | {
      readonly kind: 'table'
      readonly headers: readonly string[]
      readonly alignments: readonly CardTableAlignment[]
      readonly rows: ReadonlyArray<readonly string[]>
    }

export type CardInlineToken =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'strong'; readonly text: string }
  | { readonly kind: 'em'; readonly text: string }
  | { readonly kind: 'del'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string }
  | { readonly kind: 'image'; readonly alt: string }

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const HR_RE = /^(?:---|\*\*\*|___)$/
const UNORDERED_ITEM_RE = /^[ \t]*[-*+]\s+(.*)$/
const ORDERED_ITEM_RE = /^[ \t]*\d+[.)]\s+(.*)$/
const TASK_PREFIX_RE = /^\[([ xX])\]\s*(.*)$/
const ALERT_PREFIX_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i
const GFM_TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{1,}:?)+\s*\|?\s*$/
const SINGLE_COL_TABLE_DELIMITER_RE = /^\s*\|\s*:?-{1,}:?\s*\|\s*$/

function isTableDelimiterLine(line: string): boolean {
  return GFM_TABLE_DELIMITER_RE.test(line) || SINGLE_COL_TABLE_DELIMITER_RE.test(line)
}

function isTableRowLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '' || !trimmed.includes('|')) return false
  return trimmed.replace(/\\\|/g, '').includes('|')
}

function splitTableCells(line: string): string[] {
  let raw = line.trim()
  if (raw.startsWith('|')) raw = raw.slice(1)
  if (raw.endsWith('|') && !raw.endsWith('\\|')) raw = raw.slice(0, -1)
  const cells: string[] = []
  let current = ''
  let inCode = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (ch === '\\' && raw[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      current += ch
      continue
    }
    if (ch === '|' && !inCode) {
      cells.push(current.replace(/<br\s*\/?\s*>/gi, ' ').trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.replace(/<br\s*\/?\s*>/gi, ' ').trim())
  return cells
}

function parseTableAlignments(delimLine: string, colCount: number): CardTableAlignment[] {
  const cells = splitTableCells(delimLine)
  const out: CardTableAlignment[] = []
  for (let i = 0; i < colCount; i += 1) {
    const raw = (cells[i] ?? '').trim()
    const left = raw.startsWith(':')
    const right = raw.endsWith(':')
    if (left && right) out.push('center')
    else if (right) out.push('right')
    else out.push('left')
  }
  return out
}

function normalizeRowCellCount(cells: string[], colCount: number): string[] {
  if (cells.length === colCount) return cells
  if (cells.length > colCount) return cells.slice(0, colCount)
  return [...cells, ...Array.from({ length: colCount - cells.length }, () => '')]
}

function isBlockStart(lines: readonly string[], idx: number): boolean {
  const raw = lines[idx] ?? ''
  const trimmed = raw.trim()
  if (trimmed === '' || HR_RE.test(trimmed)) return true
  if (FENCE_OPEN_RE.test(raw)) return true
  if (HEADING_RE.test(trimmed)) return true
  if (trimmed.startsWith('>')) return true
  if (UNORDERED_ITEM_RE.test(raw) || ORDERED_ITEM_RE.test(raw)) return true
  if (idx + 1 < lines.length && isTableRowLine(raw) && isTableDelimiterLine(lines[idx + 1]!)) return true
  return false
}

export function parseCardMarkdownBlocks(markdown: string): CardBlockNode[] {
  if (markdown.trim() === '') return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: CardBlockNode[] = []

  let i = 0
  while (i < lines.length) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (trimmed === '' || HR_RE.test(trimmed)) {
      i += 1
      continue
    }

    // 1) Fenced code block
    const fence = FENCE_OPEN_RE.exec(raw)
    if (fence !== null) {
      const seq = fence[1]!
      const fenceChar = seq[0]!
      const fenceLen = seq.length
      const language = (fence[2] ?? '').trim().split(/\s+/)[0] ?? ''
      const closeRe =
        fenceChar === '`'
          ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') })
      continue
    }

    // 2) Heading
    const heading = HEADING_RE.exec(trimmed)
    if (heading !== null) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() })
      i += 1
      continue
    }

    // 3) GFM Table
    if (i + 1 < lines.length && isTableRowLine(raw) && isTableDelimiterLine(lines[i + 1]!)) {
      const headers = splitTableCells(raw)
      const colCount = Math.max(1, headers.length)
      const alignments = parseTableAlignments(lines[i + 1]!, colCount)
      const rows: string[][] = []
      i += 2
      while (i < lines.length && isTableRowLine(lines[i]!)) {
        rows.push(normalizeRowCellCount(splitTableCells(lines[i]!), colCount))
        i += 1
      }
      blocks.push({ kind: 'table', headers: normalizeRowCellCount(headers, colCount), alignments, rows })
      continue
    }

    // 4) Blockquote (with optional GitHub Alert prefix)
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i += 1
      }
      let alertKind: CardAlertKind | undefined
      const firstLine = quoteLines[0] ?? ''
      const alertMatch = ALERT_PREFIX_RE.exec(firstLine)
      if (alertMatch !== null) {
        alertKind = alertMatch[1]!.toLowerCase() as CardAlertKind
        const rest = (alertMatch[2] ?? '').trim()
        if (rest !== '') quoteLines[0] = rest
        else quoteLines.shift()
      }
      const nonEmpty = quoteLines.filter((line) => line.trim() !== '')
      if (nonEmpty.length > 0 || alertKind !== undefined) {
        blocks.push({
          kind: 'blockquote',
          ...(alertKind !== undefined ? { alertKind } : {}),
          lines: nonEmpty,
        })
      }
      continue
    }

    // 5) Unordered or ordered list (with optional GFM task checkbox)
    const unorderedMatch = UNORDERED_ITEM_RE.exec(raw)
    const orderedMatch = unorderedMatch === null ? ORDERED_ITEM_RE.exec(raw) : null
    if (unorderedMatch !== null || orderedMatch !== null) {
      const ordered = orderedMatch !== null
      const itemRe = ordered ? ORDERED_ITEM_RE : UNORDERED_ITEM_RE
      const items: Array<{ text: string; checked?: boolean }> = []
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]!)
        if (m === null) break
        const bodyText = m[1]!.trim()
        const task = !ordered ? TASK_PREFIX_RE.exec(bodyText) : null
        if (task !== null) {
          items.push({ text: task[2]!.trim(), checked: task[1]!.toLowerCase() === 'x' })
        } else {
          items.push({ text: bodyText })
        }
        i += 1
      }
      if (items.length > 0) {
        blocks.push({ kind: 'list', ordered, items })
      }
      continue
    }

    // 6) Paragraph (merge consecutive plain text lines until next block or blank)
    const paraLines: string[] = [trimmed]
    i += 1
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!.trim())
      i += 1
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') })
  }

  return blocks
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|!\[([^\]\n]*)\]\([^)\n]*\)|\[([^\]\n]+)\]\([^)\n]*\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g

export function parseCardInlineTokens(text: string): CardInlineToken[] {
  if (text === '') return []
  const tokens: CardInlineToken[] = []
  let lastIndex = 0
  INLINE_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: text.slice(lastIndex, match.index) })
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: 'code', text: match[1].slice(1, -1) })
    } else if (match[2] !== undefined) {
      tokens.push({ kind: 'image', alt: match[2].trim() })
    } else if (match[3] !== undefined) {
      tokens.push({ kind: 'link', text: match[3] })
    } else if (match[4] !== undefined) {
      tokens.push({ kind: 'strong', text: match[4] })
    } else if (match[5] !== undefined) {
      tokens.push({ kind: 'del', text: match[5] })
    } else if (match[6] !== undefined) {
      tokens.push({ kind: 'em', text: match[6] })
    }
    lastIndex = INLINE_TOKEN_RE.lastIndex
  }
  if (lastIndex < text.length) {
    tokens.push({ kind: 'text', text: text.slice(lastIndex) })
  }
  return tokens
}

function visibleInlineText(text: string): string {
  return parseCardInlineTokens(text)
    .map((tok) => (tok.kind === 'image' ? tok.alt : tok.text))
    .join('')
}

/**
 * Extract the human-visible text that `<NoteCardPreview />` renders for a given
 * Markdown preview string (excluding link URLs and table/fence syntax) so search
 * snippet fallback checks stay accurate.
 */
export function extractVisibleCardPreviewText(markdown: string): string {
  const blocks = parseCardMarkdownBlocks(markdown)
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.kind) {
      case 'heading':
      case 'paragraph':
        parts.push(visibleInlineText(block.text))
        break
      case 'code':
        parts.push(block.code)
        break
      case 'blockquote':
        parts.push(block.lines.map(visibleInlineText).join(' '))
        break
      case 'list':
        parts.push(block.items.map((item) => visibleInlineText(item.text)).join(' '))
        break
      case 'table':
        parts.push(block.headers.map(visibleInlineText).join(' '))
        for (const row of block.rows) {
          parts.push(row.map(visibleInlineText).join(' '))
        }
        break
    }
  }
  return parts.join('\n')
}
