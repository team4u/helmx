/**
 * Pure client-side note title validation and clipboard copy formatting for `builtin:notes`.
 * Zero React/DOM dependencies; Fast Refresh friendly.
 */

export const ILLEGAL_NOTE_TITLE_CHARS_RE = /[\\/:*?"<>|\x00-\x1f]/
const MAX_NOTE_TITLE_LENGTH = 180
const LEADING_H1_RE = /^[ ]{0,3}#[ \t]+\S/

export type NoteTitleValidationError = 'empty' | 'illegal_chars' | 'reserved_dot' | 'too_long'

export function validateClientNoteTitle(rawTitle: string): NoteTitleValidationError | null {
  const cleaned = rawTitle.replace(/[\r\n]+/g, ' ').trim()
  if (cleaned === '') return 'empty'
  if (ILLEGAL_NOTE_TITLE_CHARS_RE.test(cleaned)) return 'illegal_chars'
  if (cleaned === '.' || cleaned === '..' || cleaned.startsWith('.')) return 'reserved_dot'
  if (cleaned.length > MAX_NOTE_TITLE_LENGTH) return 'too_long'
  return null
}

/**
 * Produces ready-to-paste standard Markdown text for a note, promoting the
 * filename-derived `noteTitle` to `# Title` when the document doesn't already
 * begin with an ATX H1.
 */
export function buildCopyableNoteMarkdown(rawContent: string, noteTitle?: string): string {
  const cleaned = (rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent).replace(/\r\n/g, '\n')
  const firstNonEmpty = cleaned.split('\n').find((line) => line.trim() !== '')
  const bodyStartsWithH1 = firstNonEmpty !== undefined && LEADING_H1_RE.test(firstNonEmpty.replace(/\r$/, ''))
  const cleanTitle = noteTitle?.trim() ?? ''
  if (cleanTitle !== '' && !bodyStartsWithH1) {
    return cleaned.trim() === '' ? `# ${cleanTitle}` : `# ${cleanTitle}\n\n${cleaned}`
  }
  return cleaned
}
