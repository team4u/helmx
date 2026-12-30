import { isQuiet } from '../lib/quiet-turn.js'
import { agentInputSummary, isJsonObject, parseInputOrigin, type ConversationEntry, type ConversationInputChannel, type InputOrigin } from '@helmx/protocol/browser'
import { shouldDecodeText } from '../conversation/artifact-preview-text.js'
import { extractUserMessageText, parseInputChannel, triggerInputContent } from '../conversation/timeline-input.js'
import { coreRpc, workspaceFileQuery } from '../lib/api.js'

export interface OmniboxPreviewTurn {
  readonly id: number
  readonly role: InputOrigin | 'assistant' | 'input'
  readonly text: string
  readonly channel?: ConversationInputChannel
  readonly sourceLabel?: string
}
export const OMNIBOX_PREVIEW_MAX_FILE_BYTES = 64 * 1024
export const OMNIBOX_PREVIEW_MAX_FILE_LINES = 120

export type WorkspaceFileHeadPreviewResult =
  | { status: 'ready'; text: string; truncated: boolean; shownLines: number; resolvedPath?: string }
  | { status: 'binary'; size: number }

function decodeHeaderPath(raw: string | null): string | undefined {
  const t = raw?.trim()
  if (!t) return undefined
  try { return decodeURIComponent(t) } catch { return t }
}

export async function fetchWorkspaceFilePreviewHead(
  conversationId: number,
  path: string,
  signal?: AbortSignal,
  maxBytes: number = OMNIBOX_PREVIEW_MAX_FILE_BYTES,
  binding?: string,
): Promise<WorkspaceFileHeadPreviewResult> {
  const res = await coreRpc.requestRaw(
    'GET',
    `/api/conversations/${conversationId}/files/content?${workspaceFileQuery(path, binding)}&inline=1`,
    { headers: { 'X-Helmx-File-Scope': binding ? 'workspace' : 'node' }, ...(signal !== undefined ? { signal } : {}) },
  )
  const resolvedPath = decodeHeaderPath(res.headers.get('x-helmx-resolved-path'))
  const contentType = (res.headers.get('content-type') ?? '').trim()
  const declaredLen = Number(res.headers.get('content-length') ?? '')
  const declaredSize = Number.isFinite(declaredLen) && declaredLen >= 0 ? declaredLen : 0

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
        if (!value?.byteLength) continue
        const remaining = maxBytes - collected
        if (value.byteLength > remaining) {
          if (remaining > 0) { chunks.push(value.subarray(0, remaining)); collected += remaining }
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
    } finally { reader.releaseLock?.() }
    headBytes = new Uint8Array(collected)
    let offset = 0
    for (const chunk of chunks) { headBytes.set(chunk, offset); offset += chunk.byteLength }
  } else {
    const blob = await res.blob()
    reachedByteLimit = blob.size > maxBytes
    headBytes = new Uint8Array(await (reachedByteLimit ? blob.slice(0, maxBytes) : blob).arrayBuffer())
  }

  if (headBytes.includes(0)) return { status: 'binary', size: declaredSize > 0 ? declaredSize : headBytes.byteLength }
  const sliced = slicePreviewFileText(new TextDecoder('utf-8', { fatal: false }).decode(headBytes), reachedByteLimit)
  return { status: 'ready', ...sliced, ...(resolvedPath !== undefined ? { resolvedPath } : {}) }
}

function extractTextFromModelContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: 'text'; text: string } => b !== null && typeof b === 'object' && (b as Record<string, unknown>)['type'] === 'text' && typeof (b as Record<string, unknown>)['text'] === 'string')
    .map((b) => b.text)
    .join('\n')
}

export function extractOmniboxPreviewTurns(entries: ReadonlyArray<ConversationEntry>, maxTurns = 4): OmniboxPreviewTurn[] {
  const out: OmniboxPreviewTurn[] = []
  for (let i = entries.length - 1; i >= 0 && out.length < maxTurns; i -= 1) {
    const entry = entries[i]!
    if (isQuiet(entry)) continue
    const isLatest = out.length === 0
    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      const data = isJsonObject(entry.data) ? entry.data : undefined
      if (data?.quiet === true) continue
      const role = parseInputOrigin(data?.origin) ?? 'input'
      const raw = typeof data?.text === 'string' ? data.text : extractUserMessageText(entry)
      const trigger = role === 'trigger' ? triggerInputContent(raw) : undefined
      const clean = (agentInputSummary(data) ?? trigger?.text ?? raw).trim()
      const channel = role === 'human' ? parseInputChannel(data?.channel) : undefined
      if (clean !== '') out.unshift({ id: entry.id, role, text: clean.slice(0, isLatest ? 1600 : 400), channel, sourceLabel: trigger?.source })
    } else if (entry.kind === 'pi.assistant' && Array.isArray(entry.model)) {
      const joined = entry.model
        .map((m) => isJsonObject(m) && m.role === 'assistant' && (m.helmxQuiet !== true || entry.replySource)
          ? extractTextFromModelContent(m.content).trim() : '')
        .filter(Boolean)
        .join('\n')
        .trim()
      if (joined !== '') out.unshift({ id: entry.id, role: 'assistant', text: joined.slice(0, isLatest ? 4000 : 600), sourceLabel: entry.replySource?.label })
    }
  }
  return out
}

export function formatPreviewByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export function slicePreviewFileText(raw: string, forceTruncated = false): { text: string; truncated: boolean; shownLines: number } {
  const lines = raw.split(/\r?\n/)
  if (lines.length <= OMNIBOX_PREVIEW_MAX_FILE_LINES && !forceTruncated) return { text: raw, truncated: false, shownLines: lines.length }
  const visible = lines.slice(0, OMNIBOX_PREVIEW_MAX_FILE_LINES)
  return { text: visible.join('\n'), truncated: true, shownLines: visible.length }
}
