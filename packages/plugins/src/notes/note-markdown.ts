/**
 * Pure standard-Markdown note title, excerpt, and preview helpers for `builtin:notes`.
 *
 * Invariant: notes are 100% standard CommonMark files — filename (without `.md`) is the sole
 * title source, and file contents are plain Markdown with zero YAML frontmatter or magic
 * trailing-section splitting.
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
const STANDALONE_BR_PLACEHOLDER_RE = /^<br\s*\/?\s*>$/i
const LIST_ITEM_BR_PLACEHOLDER_RE = /^((?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)<br\s*\/?\s*>$/i
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/
const GFM_TABLE_DELIMITER_RE = /^\s*\|?\s*:?-{1,}:?(?:\s*\|\s*:?-{1,}:?)+\s*\|?\s*$/
const SINGLE_COL_TABLE_DELIMITER_RE = /^\s*\|\s*:?-{1,}:?\s*\|\s*$/

function isGfmTableDelimiterLine(line: string): boolean {
  return GFM_TABLE_DELIMITER_RE.test(line) || SINGLE_COL_TABLE_DELIMITER_RE.test(line)
}

function isGfmTableRowLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '' || !trimmed.includes('|')) return false
  // Avoid treating plain prose containing a lone escaped pipe as a table row.
  return trimmed.replace(/\\\|/g, '').includes('|')
}

function stripTablePipesForExcerpt(line: string): string {
  if (!isGfmTableRowLine(line)) return line
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/\s*\|\s*/g, ' ')
    .trim()
}

/** Derive the single-source note display title directly from its Vault-relative filename (without `.md`). */
export function deriveFilenameTitle(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1)
  return base.replace(/\.md$/i, '') || relPath
}

/**
 * Strictly validates a user-provided note title to be used directly as a cross-OS `.md` filename.
 * Rejects empty strings, hidden leading dots, trailing dots, control chars, and `\/:*?"<>|`.
 */
export function validateNoteFilenameTitle(rawTitle: string): string {
  if (typeof rawTitle !== 'string') {
    throw new HelmxError('validation_error', 'Note title must be a string', 400)
  }
  const trimmed = rawTitle.replace(/[\r\n]+/g, ' ').trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (trimmed.startsWith('.') || trimmed.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot start or end with a dot (.)', 400, { title: rawTitle })
  }
  if (ILLEGAL_NOTE_TITLE_CHARS_RE.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      'Note title cannot contain filename-reserved characters (\\ / : * ? " < > |)',
      400,
      { title: rawTitle },
    )
  }
  const clean = trimmed.replace(/\.md$/i, '').trim()
  if (clean === '' || clean.startsWith('.') || clean.endsWith('.')) {
    throw new HelmxError('validation_error', 'Note title cannot be empty', 400, { title: rawTitle })
  }
  if (Buffer.byteLength(`${clean}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    throw new HelmxError('validation_error', 'Note title is too long for a filename', 400, { title: rawTitle })
  }
  return clean
}

/**
 * Best-effort sanitizer for automated titles (e.g. `create` / `/capture`) so any title produces a
 * human-readable, cross-OS-safe `.md` filename without throwing on punctuation like `/` or `:`.
 */
export function sanitizeNoteFilenameTitle(rawTitle: string, fallback = 'Untitled'): string {
  const cleaned = rawTitle
    .replace(/[\r\n]+/g, ' ')
    .replace(/\.md$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '-')
    .replace(/\s{2,}/g, ' ')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  const chars = Array.from(cleaned)
  let bounded = chars.length > 80 ? chars.slice(0, 80).join('').replace(/[.\s-]+$/g, '') : cleaned
  while (bounded !== '' && Buffer.byteLength(`${bounded}.md`, 'utf8') > MAX_NOTE_FILENAME_BYTES) {
    const arr = Array.from(bounded)
    arr.pop()
    bounded = arr.join('').replace(/[.\s-]+$/g, '')
  }
  return bounded === '' || bounded.startsWith('.') ? fallback : bounded
}

function buildExcerpt(body: string, title: string, maxLength = 160): string {
  if (body === '') return ''
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' &&
        line !== '---' &&
        !STANDALONE_BR_PLACEHOLDER_RE.test(line) &&
        !isGfmTableDelimiterLine(line),
    )
    .map((line) => stripTablePipesForExcerpt(line.replace(LIST_ITEM_BR_PLACEHOLDER_RE, '$1').trim()))
    .filter((line) => line !== '' && !/^(?:[-*+]|\d+[.)])$/.test(line))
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

function sanitizePreviewMarkdownLine(line: string): string {
  const trimmedEnd = line.trimEnd()
  const trimmed = trimmedEnd.trim()
  if (trimmed === '' || STANDALONE_BR_PLACEHOLDER_RE.test(trimmed)) return ''
  const withoutListBr = trimmedEnd.replace(LIST_ITEM_BR_PLACEHOLDER_RE, '$1').trimEnd()
  if (/^(?:[-*+]|\d+[.)])$/.test(withoutListBr.trim())) return ''
  // Strip asset/remote URLs from inline images so previews never fetch network media or waste char budget.
  return withoutListBr.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => {
    const cleanAlt = alt.trim()
    return cleanAlt !== '' ? `![${cleanAlt}]()` : '![]()'
  })
}

function truncateInlineMarkdownSafely(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  let cut = line.slice(0, Math.max(1, maxChars - 1)).trimEnd()
  // Drop incomplete trailing markdown link or image syntax (`[label](partial` or `[partial`).
  cut = cut.replace(/!?\[[^\]]*\]\([^)]*$/, '').replace(/!?\[[^\]]*$/, '').trimEnd()
  // Close or strip dangling inline markers (`**`, `~~`, `` ` ``) so inline rendering stays balanced.
  const backticks = (cut.match(/`/g) ?? []).length
  if (backticks % 2 === 1) {
    const lastTick = cut.lastIndexOf('`')
    cut = cut.slice(0, lastTick).trimEnd()
  }
  const boldMarkers = (cut.match(/\*\*/g) ?? []).length
  if (boldMarkers % 2 === 1) {
    const lastBold = cut.lastIndexOf('**')
    cut = cut.slice(0, lastBold).trimEnd()
  }
  const strikeMarkers = (cut.match(/~~/g) ?? []).length
  if (strikeMarkers % 2 === 1) {
    const lastStrike = cut.lastIndexOf('~~')
    cut = cut.slice(0, lastStrike).trimEnd()
  }
  if (cut === '') cut = line.slice(0, Math.max(1, maxChars - 1)).trimEnd()
  return `${cut}…`
}

/**
 * Produce a bounded, syntactically valid Markdown preview for Notes stream cards:
 * - Preserves headings, lists, task items, blockquotes, inline formatting, GFM tables
 *   (atomically keeping header + delimiter + up to 4 data rows), and fenced code blocks
 *   (up to 4 lines, always emitting a matching closing fence);
 * - Strips Milkdown `<br />` empty placeholders and image URLs while avoiding partial
 *   broken table or fence syntax.
 */
function buildPreview(
  body: string,
  title: string,
  maxChars = PREVIEW_MAX_CHARS,
  maxLines = PREVIEW_MAX_LINES,
): string {
  if (body === '') return ''
  const rawLines = body.replace(/\r\n?/g, '\n').split('\n')

  // Drop leading blank lines and any duplicate H1 matching the note title.
  let start = 0
  while (start < rawLines.length && rawLines[start]!.trim() === '') start += 1
  if (start >= rawLines.length) return ''
  const firstHeading = /^#\s+(.+)$/.exec(rawLines[start]!.trim())
  if (firstHeading !== null && firstHeading[1]!.trim() === title.trim()) {
    start += 1
  }

  const out: string[] = []
  let prevBlank = false
  let totalChars = 0
  let truncated = false
  let lastBlockKind: 'prose' | 'table' | 'code' = 'prose'

  const pushSeparatorIfNeeded = (): boolean => {
    if (!prevBlank || out.length === 0) {
      prevBlank = false
      return true
    }
    if (out.length >= maxLines || totalChars + 1 >= maxChars) {
      truncated = true
      return false
    }
    out.push('')
    totalChars += 1
    prevBlank = false
    return true
  }

  for (let i = start; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!
    const trimmed = raw.trim()

    // 1) Blank lines, horizontal rules, and Milkdown `<br />` placeholders
    if (trimmed === '' || /^(?:---|\*\*\*|___)$/.test(trimmed) || STANDALONE_BR_PLACEHOLDER_RE.test(trimmed)) {
      if (!prevBlank && out.length > 0) prevBlank = true
      continue
    }

    // 2) Fenced code blocks (auto-closed so rendered Markdown never leaks an unclosed fence)
    const fenceOpen = FENCE_OPEN_RE.exec(raw)
    if (fenceOpen !== null) {
      const fenceSeq = fenceOpen[1]!
      const fenceChar = fenceSeq[0]!
      const fenceLen = fenceSeq.length
      const fenceInfo = (fenceOpen[2] ?? '').trim()
      const closeRe =
        fenceChar === '`'
          ? new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${fenceLen},}[ \\t]*$`)

      const codeBody: string[] = []
      let j = i + 1
      while (j < rawLines.length && !closeRe.test(rawLines[j]!)) {
        codeBody.push(rawLines[j]!.trimEnd())
        j += 1
      }
      i = j < rawLines.length ? j : rawLines.length - 1

      if (!pushSeparatorIfNeeded()) break
      const openLine = fenceInfo !== '' ? `${fenceSeq}${fenceInfo}` : fenceSeq
      const closeLine = fenceSeq
      const minBlockLines = codeBody.length > 0 ? 3 : 2
      const sepLen = out.length > 0 && out[out.length - 1] !== '' ? 1 : 0
      const minChars = sepLen + openLine.length + 1 + closeLine.length
      if (out.length + minBlockLines > maxLines || totalChars + minChars > maxChars) {
        truncated = true
        break
      }

      const keptBody: string[] = []
      let bodyChars = 0
      const maxBodyLines = Math.min(PREVIEW_MAX_CODE_LINES, maxLines - out.length - 2)
      const bodyCharBudget = maxChars - totalChars - minChars
      for (let k = 0; k < codeBody.length; k += 1) {
        const lineText = codeBody[k]!
        if (keptBody.length >= maxBodyLines) {
          truncated = true
          break
        }
        const needed = lineText.length + 1
        if (bodyChars + needed > bodyCharBudget) {
          if (keptBody.length === 0 && bodyCharBudget > 4) {
            keptBody.push(`${lineText.slice(0, bodyCharBudget - 2).trimEnd()}…`)
            bodyChars += keptBody[0]!.length + 1
          }
          truncated = true
          break
        }
        keptBody.push(lineText)
        bodyChars += needed
      }

      out.push(openLine, ...keptBody, closeLine)
      totalChars += minChars + bodyChars
      prevBlank = true
      lastBlockKind = 'code'
      continue
    }

    // 3) GFM Tables (atomic header + delimiter + up to PREVIEW_MAX_TABLE_DATA_ROWS data rows)
    const nextLine = i + 1 < rawLines.length ? rawLines[i + 1]! : ''
    if (isGfmTableRowLine(raw) && isGfmTableDelimiterLine(nextLine)) {
      const headerLine = sanitizePreviewMarkdownLine(raw).trim()
      const delimLine = nextLine.trim()
      const dataRows: string[] = []
      let j = i + 2
      while (j < rawLines.length && isGfmTableRowLine(rawLines[j]!)) {
        const cleanedRow = sanitizePreviewMarkdownLine(rawLines[j]!).trim()
        if (cleanedRow !== '') dataRows.push(cleanedRow)
        j += 1
      }
      i = j - 1

      if (!pushSeparatorIfNeeded()) break
      const sepLen = out.length > 0 && out[out.length - 1] !== '' ? 1 : 0
      const headerBlockChars = sepLen + headerLine.length + 1 + delimLine.length
      if (out.length + 2 > maxLines || totalChars + headerBlockChars > maxChars) {
        truncated = true
        break
      }

      out.push(headerLine, delimLine)
      totalChars += headerBlockChars

      const maxDataRows = Math.min(PREVIEW_MAX_TABLE_DATA_ROWS, maxLines - out.length)
      for (let r = 0; r < dataRows.length; r += 1) {
        if (r >= maxDataRows) {
          truncated = true
          break
        }
        const rowLine = dataRows[r]!
        if (totalChars + 1 + rowLine.length > maxChars) {
          truncated = true
          break
        }
        out.push(rowLine)
        totalChars += 1 + rowLine.length
      }
      prevBlank = true
      lastBlockKind = 'table'
      continue
    }

    // 4) Regular Markdown lines (headings, paragraphs, lists, task items, blockquotes)
    const cleaned = sanitizePreviewMarkdownLine(raw)
    if (cleaned === '') continue

    if (!pushSeparatorIfNeeded()) break
    if (out.length >= maxLines) {
      truncated = true
      break
    }

    const sepLen = out.length > 0 && out[out.length - 1] !== '' ? 1 : 0
    const remaining = maxChars - totalChars - sepLen
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (cleaned.length > remaining) {
      out.push(truncateInlineMarkdownSafely(cleaned, remaining))
      return out.join('\n').trim()
    }

    out.push(cleaned)
    totalChars += sepLen + cleaned.length
    lastBlockKind = 'prose'
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (out.length === 0) return ''
  if (truncated && lastBlockKind === 'prose') {
    const last = out[out.length - 1]!
    if (!last.endsWith('…')) {
      out[out.length - 1] = `${last.trimEnd()}…`
    }
  }
  return out.join('\n')
}

const FRONTMATTER_TOP_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*\s*:/

/**
 * Strip a strict leading YAML frontmatter fence purely for list excerpt / preview
 * generation so external `.md` files with frontmatter show prose instead of YAML keys.
 */
function stripLeadingFrontmatterForSummary(normalizedBody: string): string {
  if (!normalizedBody.startsWith('---')) return normalizedBody
  const lines = normalizedBody.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return normalizedBody
  const closeIdx = lines.findIndex((line, idx) => idx > 0 && (line.trim() === '---' || line.trim() === '...'))
  if (closeIdx === -1) return normalizedBody

  const fmLines = lines.slice(1, closeIdx)
  let sawKey = false
  for (const line of fmLines) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (line.length - line.trimStart().length > 0) {
      if (!sawKey) return normalizedBody
      continue
    }
    if (!FRONTMATTER_TOP_KEY_RE.test(line)) return normalizedBody
    sawKey = true
  }
  if (!sawKey && fmLines.some((line) => line.trim() !== '')) return normalizedBody
  return lines.slice(closeIdx + 1).join('\n').trim()
}

export function parseNoteMarkdown(rawContent: string, relPath: string): ParsedNoteMarkdown {
  const cleaned = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent
  const body = cleaned.replace(/\r\n?/g, '\n').trim()
  const summarySource = stripLeadingFrontmatterForSummary(body)
  const title = deriveFilenameTitle(relPath)
  return {
    title,
    body,
    excerpt: buildExcerpt(summarySource, title),
    preview: buildPreview(summarySource, title),
  }
}
