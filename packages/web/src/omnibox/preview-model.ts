/**
 * Pure data formatting & text extraction helpers for `OmniboxItemPreview` (zero React/DOM deps).
 */
import type { ConversationEntry } from '@helmx/protocol/browser'

export interface OmniboxPreviewTurn {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export const OMNIBOX_PREVIEW_MAX_FILE_BYTES = 64 * 1024
export const OMNIBOX_PREVIEW_MAX_FILE_LINES = 120

function extractTextFromModelContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object') {
      const rec = block as Record<string, unknown>
      if (rec['type'] === 'text' && typeof rec['text'] === 'string') {
        parts.push(rec['text'])
      }
    }
  }
  return parts.join('\n')
}

export function extractOmniboxPreviewTurns(
  entries: ReadonlyArray<ConversationEntry>,
  maxTurns = 4,
): OmniboxPreviewTurn[] {
  const out: OmniboxPreviewTurn[] = []
  for (let i = entries.length - 1; i >= 0 && out.length < maxTurns; i -= 1) {
    const entry = entries[i]!
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      const data = entry.data !== null && typeof entry.data === 'object' ? (entry.data as Record<string, unknown>) : null
      const rawText = typeof data?.['text'] === 'string' ? data['text'] : ''
      const clean = rawText.trim()
      if (clean !== '') {
        out.unshift({ id: entry.id, role: 'user', text: clean.slice(0, 400) })
      }
      continue
    }
    if (entry.kind === 'pi.assistant' && Array.isArray(entry.model)) {
      const parts: string[] = []
      for (const msg of entry.model) {
        if (msg !== null && typeof msg === 'object') {
          const rec = msg as Record<string, unknown>
          const text = extractTextFromModelContent(rec['content']).trim()
          if (text !== '') parts.push(text)
        }
      }
      const joined = parts.join('\n').trim()
      if (joined !== '') {
        out.unshift({ id: entry.id, role: 'assistant', text: joined.slice(0, 600) })
      }
    }
  }
  return out
}

export function formatPreviewByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function slicePreviewFileText(raw: string): {
  text: string
  truncated: boolean
  shownLines: number
} {
  const lines = raw.split(/\r?\n/)
  if (lines.length <= OMNIBOX_PREVIEW_MAX_FILE_LINES) {
    return { text: raw, truncated: false, shownLines: lines.length }
  }
  return {
    text: lines.slice(0, OMNIBOX_PREVIEW_MAX_FILE_LINES).join('\n'),
    truncated: true,
    shownLines: OMNIBOX_PREVIEW_MAX_FILE_LINES,
  }
}

export function isLikelyTextBlob(blob: Blob): boolean {
  if (blob.size > OMNIBOX_PREVIEW_MAX_FILE_BYTES) return false
  const mime = (blob.type || '').toLowerCase()
  if (mime === '' || mime.startsWith('text/')) return true
  return (
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('typescript') ||
    mime.includes('xml') ||
    mime.includes('yaml') ||
    mime.includes('toml') ||
    mime.includes('svg') ||
    mime === 'application/octet-stream'
  )
}
