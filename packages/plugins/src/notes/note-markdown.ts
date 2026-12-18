/**
 * Pure standard-Markdown note title, excerpt, and preview helpers for `builtin:notes`.
 * Invariant: filename (without `.md`) is the sole title source; file content is plain Markdown.
 */
import { HelmxError } from '@helmx/protocol'

export interface ParsedNoteMarkdown {
  title: string
  body: string
  excerpt: string
  preview: string
}

export const ILLEGAL_NOTE_TITLE_CHARS_RE = /[<>:"/\\|?*\x00-\x1f\x7f]/
const MAX_NOTE_FILENAME_BYTES = 200
const PREVIEW_MAX_CHARS = 720
const PREVIEW_MAX_LINES = 14
const PREVIEW_MAX_TABLE_DATA_ROWS = 4
const PREVIEW_MAX_CODE_LINES = 4
const STANDALONE_BR_RE = /^<br\s*\/?\s*>$/i
const LIST_ITEM_BR_RE = /^((?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)<br\s*\/?\s*>$/i
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/
const GFM_TABLE_DELIM_RE = /^\s*(?:\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{1,}:?)+\s*\|?|\|\s*:?-{1,}:?\s*\|)\s*$/
const FRONTMATTER_TOP_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*\s*:/

const isGfmTableRow = (line: string): boolean => {
  const t = line.trim()
  return t !== '' && t.includes('|') && t.replace(/\\\|/g, '').includes('|')
}

export function deriveFilenameTitle(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf('/') + 1).replace(/\.md$/i, '') || relPath
}

export function validateNoteFilenameTitle(rawTitle: string): string {
  if (typeof rawTitle !== 'string') throw new HelmxError('validation_error', 'Note title must be a string', 400)
  const trimmed = rawTitle.replace(/[\r\n]+/g, ' ').trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (trimmed.startsWith('.') || trimmed.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot start or end with a dot (.)', 400, { title: rawTitle })
  }
  if (ILLEGAL_NOTE_TITLE_CHARS_RE.test(trimmed)) {
    throw new HelmxError('validation_error', 'Note title cannot contain filename-reserved characters (\\ / : * ? " < > |)', 400, { title: rawTitle })
  }
  const clean = trimmed.replace(/\.md$/i, '').trim()
  if (!clean || clean.startsWith('.') || clean.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (Buffer.byteLength(`${clean}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    throw new HelmxError('validation_error', 'Note title is too long for a filename', 400, { title: rawTitle })
  }
  return clean
}

export function sanitizeNoteFilenameTitle(rawTitle: string, fallback = 'Untitled'): string {
  const cleaned = rawTitle
    .replace(/[\r\n]+/g, ' ')
    .replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '-')
    .replace(/\s{2,}/g, ' ')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  const chars = Array.from(cleaned)
  let bounded = chars.length > 80 ? chars.slice(0, 80).join('').replace(/[.\s-]+$/g, '') : cleaned
  while (bounded !== '' && Buffer.byteLength(`${bounded}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    const arr = Array.from(bounded)
    arr.pop()
    bounded = arr.join('').replace(/[.\s-]+$/g, '')
  }
  return !bounded || bounded.startsWith('.') ? fallback : bounded
}

function buildExcerpt(body: string, title: string, maxLength = 160): string {
  if (!body) return ''
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && l !== '---' && !STANDALONE_BR_RE.test(l) && !GFM_TABLE_DELIM_RE.test(l))
    .map((l) => {
      const stripped = l.replace(LIST_ITEM_BR_RE, '$1').trim()
      return isGfmTableRow(stripped)
        ? stripped.replace(/^\s*\||\|\s*$/g, '').replace(/<br\s*\/?\s*>/gi, ' ').replace(/\s*\|\s*/g, ' ').trim()
        : stripped
    })
    .filter((l) => l !== '' && !/^(?:[-*+]|\d+[.)])$/.test(l))
  if (lines.length === 0) return ''

  const h1 = /^#\s+(.+)$/.exec(lines[0]!)
  const bodyLines = h1 && h1[1]!.trim() === title.trim() ? lines.slice(1) : lines
  const joined = bodyLines
    .join(' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/g, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return joined.length <= maxLength ? joined : `${joined.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

function sanitizePreviewLine(line: string): string {
  const trimmedEnd = line.trimEnd()
  const trimmed = trimmedEnd.trim()
  if (!trimmed || STANDALONE_BR_RE.test(trimmed)) return ''
  const withoutListBr = trimmedEnd.replace(LIST_ITEM_BR_RE, '$1').trimEnd()
  if (/^(?:[-*+]|\d+[.)])$/.test(withoutListBr.trim())) return ''
  return withoutListBr.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? `![${alt.trim()}]()` : '![]()'))
}

function truncateInlineSafely(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  let cut = line.slice(0, Math.max(1, maxChars - 1)).trimEnd()
  cut = cut.replace(/!?\[[^\]]*\]\([^)]*$/, '').replace(/!?\[[^\]]*$/, '').trimEnd()
  for (const [re, token] of [[/`/g, '`'], [/\*\*/g, '**'], [/~~/g, '~~']] as const) {
    if ((cut.match(re) ?? []).length % 2 === 1) cut = cut.slice(0, cut.lastIndexOf(token)).trimEnd()
  }
  return `${cut || line.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function buildPreview(body: string, title: string, maxChars = PREVIEW_MAX_CHARS, maxLines = PREVIEW_MAX_LINES): string {
  if (!body) return ''
  const rawLines = body.replace(/\r\n?/g, '\n').split('\n')
  let start = 0
  while (start < rawLines.length && rawLines[start]!.trim() === '') start += 1
  if (start >= rawLines.length) return ''
  const h1 = /^#\s+(.+)$/.exec(rawLines[start]!.trim())
  if (h1 && h1[1]!.trim() === title.trim()) start += 1

  const out: string[] = []
  let prevBlank = false
  let totalChars = 0
  let truncated = false
  let lastKind: 'prose' | 'table' | 'code' = 'prose'

  const pushSep = (): boolean => {
    if (!prevBlank || out.length === 0) { prevBlank = false; return true }
    if (out.length >= maxLines || totalChars + 1 >= maxChars) { truncated = true; return false }
    out.push('')
    totalChars += 1
    prevBlank = false
    return true
  }
  const sepLenOf = (): number => (out.length > 0 && out[out.length - 1] !== '' ? 1 : 0)

  for (let i = start; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!
    const trimmed = raw.trim()
    if (!trimmed || /^(?:---|\*\*\*|___)$/.test(trimmed) || STANDALONE_BR_RE.test(trimmed)) {
      if (!prevBlank && out.length > 0) prevBlank = true
      continue
    }

    const fenceOpen = FENCE_OPEN_RE.exec(raw)
    if (fenceOpen) {
      const fenceSeq = fenceOpen[1]!
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceSeq[0]}{${fenceSeq.length},}[ \\t]*$`)
      const codeBody: string[] = []
      let j = i + 1
      while (j < rawLines.length && !closeRe.test(rawLines[j]!)) { codeBody.push(rawLines[j]!.trimEnd()); j += 1 }
      i = j < rawLines.length ? j : rawLines.length - 1

      if (!pushSep()) break
      const openLine = (fenceOpen[2] ?? '').trim() ? `${fenceSeq}${(fenceOpen[2] ?? '').trim()}` : fenceSeq
      const minChars = sepLenOf() + openLine.length + 1 + fenceSeq.length
      if (out.length + (codeBody.length > 0 ? 3 : 2) > maxLines || totalChars + minChars > maxChars) {
        truncated = true
        break
      }
      const keptBody: string[] = []
      let bodyChars = 0
      const maxBodyLines = Math.min(PREVIEW_MAX_CODE_LINES, maxLines - out.length - 2)
      const budget = maxChars - totalChars - minChars
      for (const lineText of codeBody) {
        if (keptBody.length >= maxBodyLines) { truncated = true; break }
        const needed = lineText.length + 1
        if (bodyChars + needed > budget) {
          if (keptBody.length === 0 && budget > 4) {
            keptBody.push(`${lineText.slice(0, budget - 2).trimEnd()}…`)
            bodyChars += keptBody[0]!.length + 1
          }
          truncated = true
          break
        }
        keptBody.push(lineText)
        bodyChars += needed
      }
      out.push(openLine, ...keptBody, fenceSeq)
      totalChars += minChars + bodyChars
      prevBlank = true
      lastKind = 'code'
      continue
    }

    const nextLine = i + 1 < rawLines.length ? rawLines[i + 1]! : ''
    if (isGfmTableRow(raw) && GFM_TABLE_DELIM_RE.test(nextLine)) {
      const headerLine = sanitizePreviewLine(raw).trim()
      const delimLine = nextLine.trim()
      const dataRows: string[] = []
      let j = i + 2
      while (j < rawLines.length && isGfmTableRow(rawLines[j]!)) {
        const cleanedRow = sanitizePreviewLine(rawLines[j]!).trim()
        if (cleanedRow) dataRows.push(cleanedRow)
        j += 1
      }
      i = j - 1

      if (!pushSep()) break
      const headerChars = sepLenOf() + headerLine.length + 1 + delimLine.length
      if (out.length + 2 > maxLines || totalChars + headerChars > maxChars) { truncated = true; break }
      out.push(headerLine, delimLine)
      totalChars += headerChars
      const maxDataRows = Math.min(PREVIEW_MAX_TABLE_DATA_ROWS, maxLines - out.length)
      for (let r = 0; r < dataRows.length; r += 1) {
        if (r >= maxDataRows || totalChars + 1 + dataRows[r]!.length > maxChars) { truncated = true; break }
        out.push(dataRows[r]!)
        totalChars += 1 + dataRows[r]!.length
      }
      prevBlank = true
      lastKind = 'table'
      continue
    }

    const cleaned = sanitizePreviewLine(raw)
    if (!cleaned) continue
    if (!pushSep()) break
    const sepLen = sepLenOf()
    const remaining = maxChars - totalChars - sepLen
    if (out.length >= maxLines || remaining <= 0) { truncated = true; break }
    if (cleaned.length > remaining) {
      out.push(truncateInlineSafely(cleaned, remaining))
      return out.join('\n').trim()
    }
    out.push(cleaned)
    totalChars += sepLen + cleaned.length
    lastKind = 'prose'
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (out.length === 0) return ''
  if (truncated && lastKind === 'prose' && !out[out.length - 1]!.endsWith('…')) {
    out[out.length - 1] = `${out[out.length - 1]!.trimEnd()}…`
  }
  return out.join('\n')
}

function stripLeadingFrontmatterForSummary(normalizedBody: string): string {
  if (!normalizedBody.startsWith('---')) return normalizedBody
  const lines = normalizedBody.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return normalizedBody
  const closeIdx = lines.findIndex((l, idx) => idx > 0 && (l.trim() === '---' || l.trim() === '...'))
  if (closeIdx === -1) return normalizedBody
  const fmLines = lines.slice(1, closeIdx)
  let sawKey = false
  for (const line of fmLines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (line.length - line.trimStart().length > 0) { if (!sawKey) return normalizedBody; continue }
    if (!FRONTMATTER_TOP_KEY_RE.test(line)) return normalizedBody
    sawKey = true
  }
  if (!sawKey && fmLines.some((l) => l.trim() !== '')) return normalizedBody
  return lines.slice(closeIdx + 1).join('\n').trim()
}

/**
 * Line-preserving source normalization shared by the derived index: strips a BOM and folds CRLF/CR to LF
 * without trimming, so 1-based line numbers computed on the result are raw file lines.
 */
export function normalizeNoteSourceText(rawContent: string): string {
  return (rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent).replace(/\r\n?/g, '\n')
}

export function parseNoteMarkdown(rawContent: string, relPath: string): ParsedNoteMarkdown {
  const body = normalizeNoteSourceText(rawContent).trim()
  const summarySource = stripLeadingFrontmatterForSummary(body)
  const title = deriveFilenameTitle(relPath)
  return { title, body, excerpt: buildExcerpt(summarySource, title), preview: buildPreview(summarySource, title) }
}
