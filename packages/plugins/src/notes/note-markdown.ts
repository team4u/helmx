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
const STANDALONE_BR_PLACEHOLDER_RE = /^<br\s*\/?\s*>$/i
const LIST_ITEM_BR_PLACEHOLDER_RE = /^((?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)<br\s*\/?\s*>$/i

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
    .filter((line) => line !== '' && line !== '---' && !STANDALONE_BR_PLACEHOLDER_RE.test(line))
    .map((line) => line.replace(LIST_ITEM_BR_PLACEHOLDER_RE, '$1').trim())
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

function cleanPreviewLine(line: string): string {
  if (STANDALONE_BR_PLACEHOLDER_RE.test(line)) return ''
  const withoutListBr = line.replace(LIST_ITEM_BR_PLACEHOLDER_RE, '$1').trim()
  if (/^(?:[-*+]|\d+[.)])$/.test(withoutListBr)) return ''
  return withoutListBr
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:>\s*)+/, '')
    .replace(/^[-*+]\s+\[([xX])\]\s*/, '[x] ')
    .replace(/^[-*+]\s+\[\s\]\s*/, '[ ] ')
    .replace(/^[-*+]\s+/, '• ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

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
  let inCodeFence = false
  let prevBlank = true
  let totalChars = 0
  let truncated = false

  for (let i = start; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!
    const trimmed = raw.trim()
    if (trimmed.startsWith('```')) {
      inCodeFence = !inCodeFence
      continue
    }
    if (!inCodeFence && (trimmed === '' || /^(?:---|\*\*\*|___)$/.test(trimmed))) {
      if (!prevBlank && out.length > 0) {
        prevBlank = true
      }
      continue
    }

    const cleaned = inCodeFence ? raw.trimEnd() : cleanPreviewLine(trimmed)
    if (cleaned === '') continue

    // Preserve a single blank line between paragraphs when space remains.
    if (prevBlank && out.length > 0) {
      if (out.length >= maxLines || totalChars + 1 >= maxChars) {
        truncated = true
        break
      }
      out.push('')
      totalChars += 1
    }
    prevBlank = false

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
      out.push(`${cleaned.slice(0, Math.max(1, remaining - 1)).trimEnd()}…`)
      return out.join('\n').trim()
    }

    out.push(cleaned)
    totalChars += sepLen + cleaned.length
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  if (out.length === 0) return ''
  if (truncated) {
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
