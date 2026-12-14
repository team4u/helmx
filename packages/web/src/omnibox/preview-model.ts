/**
 * Pure data formatting & text extraction helpers for `OmniboxItemPreview` (zero React/DOM deps).
 */
import type { ConversationEntry } from '@helmx/protocol/browser'
import { shouldDecodeText } from '../conversation/artifact-preview-text.js'
import { coreRpc } from '../lib/api.js'

export interface OmniboxPreviewTurn {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export const OMNIBOX_PREVIEW_MAX_FILE_BYTES = 64 * 1024
export const OMNIBOX_PREVIEW_MAX_FILE_LINES = 120

export type WorkspaceFileHeadPreviewResult =
  | {
      status: 'ready'
      text: string
      truncated: boolean
      shownLines: number
      resolvedPath?: string
    }
  | { status: 'binary'; size: number }

function decodeHeaderPath(raw: string | null): string | undefined {
  if (raw === null || raw.trim() === '') return undefined
  try {
    return decodeURIComponent(raw.trim())
  } catch {
    return raw.trim()
  }
}

/**
 * Fetch only the leading bytes of a workspace file for Omnibox preview:
 * - Cancels the HTTP stream immediately on binary responses or once `maxBytes`
 *   is reached so giant files are never downloaded or decoded in full before truncating.
 * - Falls back to bounded `blob.slice(0, maxBytes)` when `response.body` is unavailable.
 */
export async function fetchWorkspaceFilePreviewHead(
  conversationId: number,
  path: string,
  signal?: AbortSignal,
  maxBytes: number = OMNIBOX_PREVIEW_MAX_FILE_BYTES,
): Promise<WorkspaceFileHeadPreviewResult> {
  const res = await coreRpc.requestRaw(
    'GET',
    `/api/conversations/${conversationId}/files/content?path=${encodeURIComponent(path)}&inline=1`,
    {
      headers: { 'X-Helmx-File-Scope': 'node' },
      ...(signal !== undefined ? { signal } : {}),
    },
  )
  const resolvedPath = decodeHeaderPath(res.headers.get('x-helmx-resolved-path'))
  const contentType = (res.headers.get('content-type') ?? '').trim()
  const declaredLenRaw = Number(res.headers.get('content-length') ?? '')
  const declaredSize = Number.isFinite(declaredLenRaw) && declaredLenRaw >= 0 ? declaredLenRaw : 0

  if (!shouldDecodeText({ name: path }, contentType)) {
    await res.body?.cancel().catch(() => {})
    return { status: 'binary', size: declaredSize }
  }

  let headBytes: Uint8Array
  let reachedByteLimit = false

  if (res.body !== null && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let collected = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined || value.byteLength === 0) continue
        const remaining = maxBytes - collected
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining))
            collected += remaining
          }
          reachedByteLimit = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value)
        collected += value.byteLength
        if (collected >= maxBytes && declaredSize > maxBytes) {
          reachedByteLimit = true
          await reader.cancel().catch(() => {})
          break
        }
      }
    } finally {
      reader.releaseLock?.()
    }
    headBytes = new Uint8Array(collected)
    let offset = 0
    for (const chunk of chunks) {
      headBytes.set(chunk, offset)
      offset += chunk.byteLength
    }
  } else {
    const blob = await res.blob()
    reachedByteLimit = blob.size > maxBytes
    const headBlob = reachedByteLimit ? blob.slice(0, maxBytes) : blob
    headBytes = new Uint8Array(await headBlob.arrayBuffer())
  }

  if (headBytes.includes(0)) {
    return { status: 'binary', size: declaredSize > 0 ? declaredSize : headBytes.byteLength }
  }

  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(headBytes)
  const sliced = slicePreviewFileText(decoded, reachedByteLimit)
  return {
    status: 'ready',
    ...sliced,
    ...(resolvedPath !== undefined ? { resolvedPath } : {}),
  }
}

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
    const isLatest = out.length === 0
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      const data = entry.data !== null && typeof entry.data === 'object' ? (entry.data as Record<string, unknown>) : null
      const rawText = typeof data?.['text'] === 'string' ? data['text'] : ''
      const clean = rawText.trim()
      if (clean !== '') {
        out.unshift({ id: entry.id, role: 'user', text: clean.slice(0, isLatest ? 1600 : 400) })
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
        out.unshift({ id: entry.id, role: 'assistant', text: joined.slice(0, isLatest ? 4000 : 600) })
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

export function slicePreviewFileText(
  raw: string,
  forceTruncated = false,
): {
  text: string
  truncated: boolean
  shownLines: number
} {
  const lines = raw.split(/\r?\n/)
  if (lines.length <= OMNIBOX_PREVIEW_MAX_FILE_LINES && !forceTruncated) {
    return { text: raw, truncated: false, shownLines: lines.length }
  }
  const visibleLines = lines.slice(0, OMNIBOX_PREVIEW_MAX_FILE_LINES)
  return {
    text: visibleLines.join('\n'),
    truncated: true,
    shownLines: visibleLines.length,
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
