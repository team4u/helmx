/**
 * Lightweight, non-interactive Markdown block & inline parser for `NoteCardPreview`.
 */
export type CardTableAlignment = 'left' | 'center' | 'right'
export type CardAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'
export type CardBlockNode =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'code'; readonly language: string; readonly code: string }
  | { readonly kind: 'blockquote'; readonly alertKind?: CardAlertKind; readonly lines: readonly string[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: ReadonlyArray<{ readonly text: string; readonly checked?: boolean }> }
  | { readonly kind: 'table'; readonly headers: readonly string[]; readonly alignments: readonly CardTableAlignment[]; readonly rows: ReadonlyArray<readonly string[]> }

export type CardInlineToken =
  | { readonly kind: 'text' | 'strong' | 'em' | 'del' | 'code' | 'link'; readonly text: string }
  | { readonly kind: 'image'; readonly alt: string }

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/
const HR_RE = /^(?:---|\*\*\*|___)$/
const UNORDERED_RE = /^[ \t]*[-*+]\s+(.*)$/
const ORDERED_RE = /^[ \t]*\d+[.)]\s+(.*)$/
const TASK_RE = /^\[([ xX])\]\s*(.*)$/
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i
const TABLE_DELIM_RE = /^\s*(?:\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{1,}:?)+\s*\|?|\|\s*:?-{1,}:?\s*\|)\s*$/
const INLINE_TOKEN_RE = /(`[^`\n]+`)|!\[([^\]\n]*)\]\([^)\n]*\)|\[([^\]\n]+)\]\([^)\n]*\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g

const isTableRow = (line: string): boolean => {
  const t = line.trim()
  return t !== '' && t.includes('|') && t.replace(/\\\|/g, '').includes('|')
}

function splitTableCells(line: string): string[] {
  let raw = line.trim()
  if (raw.startsWith('|')) raw = raw.slice(1)
  if (raw.endsWith('|') && !raw.endsWith('\\|')) raw = raw.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  let inCode = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (ch === '\\' && raw[i + 1] === '|') { cur += '|'; i += 1; continue }
    if (ch === '`') { inCode = !inCode; cur += ch; continue }
    if (ch === '|' && !inCode) { cells.push(cur.replace(/<br\s*\/?\s*>/gi, ' ').trim()); cur = ''; continue }
    cur += ch
  }
  cells.push(cur.replace(/<br\s*\/?\s*>/gi, ' ').trim())
  return cells
}

const padRow = (cells: string[], cols: number): string[] =>
  cells.length >= cols ? cells.slice(0, cols) : [...cells, ...Array<string>(cols - cells.length).fill('')]

const isBlockStart = (lines: readonly string[], idx: number): boolean => {
  const raw = lines[idx] ?? ''
  const trimmed = raw.trim()
  return (
    !trimmed || HR_RE.test(trimmed) || FENCE_OPEN_RE.test(raw) || HEADING_RE.test(trimmed) ||
    trimmed.startsWith('>') || UNORDERED_RE.test(raw) || ORDERED_RE.test(raw) ||
    (idx + 1 < lines.length && isTableRow(raw) && TABLE_DELIM_RE.test(lines[idx + 1]!))
  )
}

export function parseCardMarkdownBlocks(markdown: string): CardBlockNode[] {
  if (!markdown.trim()) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: CardBlockNode[] = []
  let i = 0
  while (i < lines.length) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (!trimmed || HR_RE.test(trimmed)) { i += 1; continue }

    const fence = FENCE_OPEN_RE.exec(raw)
    if (fence) {
      const seq = fence[1]!
      const closeRe = new RegExp(`^[ \\t]{0,3}${seq[0]}{${seq.length},}[ \\t]*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i]!)) { codeLines.push(lines[i]!); i += 1 }
      if (i < lines.length) i += 1
      blocks.push({ kind: 'code', language: (fence[2] ?? '').trim().split(/\s+/)[0] ?? '', code: codeLines.join('\n') })
      continue
    }

    const heading = HEADING_RE.exec(trimmed)
    if (heading) { blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.trim() }); i += 1; continue }

    if (i + 1 < lines.length && isTableRow(raw) && TABLE_DELIM_RE.test(lines[i + 1]!)) {
      const headers = splitTableCells(raw)
      const cols = Math.max(1, headers.length)
      const delimCells = splitTableCells(lines[i + 1]!)
      const alignments: CardTableAlignment[] = Array.from({ length: cols }, (_, c) => {
        const rawCell = (delimCells[c] ?? '').trim()
        return rawCell.startsWith(':') && rawCell.endsWith(':') ? 'center' : rawCell.endsWith(':') ? 'right' : 'left'
      })
      const rows: string[][] = []
      i += 2
      while (i < lines.length && isTableRow(lines[i]!)) { rows.push(padRow(splitTableCells(lines[i]!), cols)); i += 1 }
      blocks.push({ kind: 'table', headers: padRow(headers, cols), alignments, rows })
      continue
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) { quoteLines.push(lines[i]!.trim().replace(/^>\s?/, '')); i += 1 }
      let alertKind: CardAlertKind | undefined
      const alertMatch = ALERT_RE.exec(quoteLines[0] ?? '')
      if (alertMatch) {
        alertKind = alertMatch[1]!.toLowerCase() as CardAlertKind
        const rest = (alertMatch[2] ?? '').trim()
        if (rest) quoteLines[0] = rest
        else quoteLines.shift()
      }
      const nonEmpty = quoteLines.filter((l) => l.trim() !== '')
      if (nonEmpty.length > 0 || alertKind) blocks.push({ kind: 'blockquote', ...(alertKind ? { alertKind } : {}), lines: nonEmpty })
      continue
    }

    const isUnordered = UNORDERED_RE.test(raw)
    if (isUnordered || ORDERED_RE.test(raw)) {
      const ordered = !isUnordered
      const re = ordered ? ORDERED_RE : UNORDERED_RE
      const items: Array<{ text: string; checked?: boolean }> = []
      while (i < lines.length) {
        const m = re.exec(lines[i]!)
        if (!m) break
        const body = m[1]!.trim()
        const task = !ordered ? TASK_RE.exec(body) : null
        items.push(task ? { text: task[2]!.trim(), checked: task[1]!.toLowerCase() === 'x' } : { text: body })
        i += 1
      }
      if (items.length > 0) blocks.push({ kind: 'list', ordered, items })
      continue
    }

    const paraLines = [trimmed]
    i += 1
    while (i < lines.length && !isBlockStart(lines, i)) { paraLines.push(lines[i]!.trim()); i += 1 }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') })
  }
  return blocks
}

export function parseCardInlineTokens(text: string): CardInlineToken[] {
  if (!text) return []
  const tokens: CardInlineToken[] = []
  let lastIndex = 0
  for (const m of text.matchAll(INLINE_TOKEN_RE)) {
    if (m.index > lastIndex) tokens.push({ kind: 'text', text: text.slice(lastIndex, m.index) })
    if (m[1] !== undefined) tokens.push({ kind: 'code', text: m[1].slice(1, -1) })
    else if (m[2] !== undefined) tokens.push({ kind: 'image', alt: m[2].trim() })
    else if (m[3] !== undefined) tokens.push({ kind: 'link', text: m[3] })
    else if (m[4] !== undefined) tokens.push({ kind: 'strong', text: m[4] })
    else if (m[5] !== undefined) tokens.push({ kind: 'del', text: m[5] })
    else if (m[6] !== undefined) tokens.push({ kind: 'em', text: m[6] })
    lastIndex = m.index + m[0].length
  }
  if (lastIndex < text.length) tokens.push({ kind: 'text', text: text.slice(lastIndex) })
  return tokens
}

const visibleInlineText = (text: string): string =>
  parseCardInlineTokens(text).map((t) => (t.kind === 'image' ? t.alt : t.text)).join('')

export function extractVisibleCardPreviewText(markdown: string): string {
  const parts: string[] = []
  for (const block of parseCardMarkdownBlocks(markdown)) {
    if (block.kind === 'heading' || block.kind === 'paragraph') parts.push(visibleInlineText(block.text))
    else if (block.kind === 'code') parts.push(block.code)
    else if (block.kind === 'blockquote') parts.push(block.lines.map(visibleInlineText).join(' '))
    else if (block.kind === 'list') parts.push(block.items.map((x) => visibleInlineText(x.text)).join(' '))
    else { parts.push(block.headers.map(visibleInlineText).join(' ')); for (const r of block.rows) parts.push(r.map(visibleInlineText).join(' ')) }
  }
  return parts.join('\n')
}
