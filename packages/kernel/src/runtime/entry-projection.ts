import type { ConversationEntry } from '@helmx/protocol'

const SIGNATURE_KEYS: ReadonlySet<string> = new Set(['thinkingSignature', 'textSignature', 'thoughtSignature'])
export const TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS = 1536
export const TOOL_RESULT_HEAD_CHARS = 1024
export const TOOL_RESULT_TAIL_CHARS = 512
export const ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS = 6_144

const ARTIFACT_SPILL_MARKER_RE = /\[Artifact\]\s+id=/
const ARTIFACT_LINE_RE = /\[Artifact\]\s+id=[A-Za-z0-9][A-Za-z0-9._:-]{0,127}[^\n]*/
const COMPACT_TEXT_MAX_CHARS = 400
const COMPACT_TOOL_ARGS_MAX_CHARS = 240
const COMPACT_TOOL_RESULT_MAX_CHARS = 200

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const isPlainTextContent = (c: unknown): c is string | ReadonlyArray<{ type: 'text'; text: string }> =>
  typeof c === 'string' || (Array.isArray(c) && c.every((b) => isObj(b) && b['type'] === 'text' && typeof b['text'] === 'string'))
const isImageBlock = (b: unknown): b is { type: 'image'; mimeType: string } => isObj(b) && b['type'] === 'image' && typeof b['mimeType'] === 'string'
const combinedTextOf = (c: string | ReadonlyArray<{ type: 'text'; text: string }>): string => (typeof c === 'string' ? c : c.map((b) => b.text).join(''))
const parsableJson = (s: string): boolean => { try { JSON.parse(s); return true } catch { return false } }

function mapModel(entry: ConversationEntry, fn: (m: unknown) => unknown): ConversationEntry {
  if (!entry.model) return entry
  let changed = false
  const model = entry.model.map((m) => { const next = fn(m); if (next !== m) changed = true; return next })
  return changed ? { ...entry, model } : entry
}

export function stripEntrySignatures(entry: ConversationEntry): ConversationEntry {
  return mapModel(entry, (message) => {
    if (!isObj(message) || message['role'] !== 'assistant' || !Array.isArray(message['content'])) return message
    let contentChanged = false
    const content = message['content'].map((block) => {
      if (!isObj(block) || Object.getPrototypeOf(block) !== Object.prototype) return block
      let blockChanged = false
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(block)) {
        if (SIGNATURE_KEYS.has(k)) blockChanged = true
        else out[k] = v
      }
      if (!blockChanged) return block
      contentChanged = true
      return out
    })
    return contentChanged ? { ...message, content } : message
  })
}

function isStructuredJsonText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false
  if (parsableJson(trimmed)) return true
  const lines = trimmed.split('\n')
  for (let drop = 1; drop <= Math.min(4, lines.length - 1); drop += 1) {
    const cand = lines.slice(0, lines.length - drop).join('\n').trim()
    if (!cand || (!cand.startsWith('{') && !cand.startsWith('['))) break
    if (lines.slice(lines.length - drop).every((l) => /^\[[^\n]*\]\s*$/.test(l.trim())) && parsableJson(cand)) return true
  }
  return false
}

function shouldTruncateToolText(text: string): boolean {
  return text.length > TOOL_RESULT_TRUNCATE_THRESHOLD_CHARS &&
    !isStructuredJsonText(text) &&
    !(ARTIFACT_SPILL_MARKER_RE.test(text) && text.length <= ARTIFACT_SPILL_PREVIEW_EXEMPT_MAX_CHARS)
}

function truncatePlainText(text: string): { text: string; totalChars: number; totalLines: number } {
  const totalChars = text.length, totalLines = text === '' ? 0 : text.split('\n').length
  const omitted = totalChars - TOOL_RESULT_HEAD_CHARS - TOOL_RESULT_TAIL_CHARS
  const marker = `\n\n...[helmx truncate: omitted ${omitted} characters (${totalChars} chars / ${totalLines} lines; GET /api/conversations/<id>/entries/<entryId> for untruncated original text)]...\n\n`
  return { text: `${text.slice(0, TOOL_RESULT_HEAD_CHARS)}${marker}${text.slice(totalChars - TOOL_RESULT_TAIL_CHARS)}`, totalChars, totalLines }
}

function projectToolResultMessage(message: unknown): unknown {
  if (!isObj(message) || (message['role'] !== 'toolResult' && message['role'] !== 'tool')) return message
  const content = message['content']
  if (Array.isArray(content) && content.some(isImageBlock)) {
    const blocks = content.map((b) => (isImageBlock(b) ? { type: 'text' as const, text: `[image: ${b.mimeType}]` } : b))
    if (isPlainTextContent(blocks)) {
      const text = combinedTextOf(blocks)
      if (shouldTruncateToolText(text)) {
        const t = truncatePlainText(text)
        return { ...message, content: [{ type: 'text', text: t.text }], truncated: true as const, totalChars: t.totalChars, totalLines: t.totalLines }
      }
    }
    return { ...message, content: blocks, truncated: true as const }
  }
  if (!isPlainTextContent(content)) return message
  const text = combinedTextOf(content)
  if (!shouldTruncateToolText(text)) return message
  const t = truncatePlainText(text)
  return {
    ...message, content: typeof content === 'string' ? t.text : [{ type: 'text', text: t.text }],
    truncated: true as const, totalChars: t.totalChars, totalLines: t.totalLines,
  }
}

export function projectDetailEntry(entry: ConversationEntry): ConversationEntry | undefined {
  if (entry.kind === 'pi.system') return undefined
  const stripped = stripEntrySignatures(entry)
  return stripped.kind === 'pi.tool-result' ? mapModel(stripped, projectToolResultMessage) : stripped
}

function summarizeUnknownContent(content: unknown): string {
  if (!Array.isArray(content)) return '[non-text content]'
  return content.map((b) => (isObj(b) && b['type'] === 'text' && typeof b['text'] === 'string' ? b['text'] : isImageBlock(b) ? `[image: ${b.mimeType}]` : '[non-text content]')).join('\n')
}

function projectCompactAssistantMessage(message: unknown): unknown {
  if (!isObj(message) || message['role'] !== 'assistant' || !Array.isArray(message['content'])) return message
  const content: unknown[] = []
  for (const block of message['content']) {
    if (!isObj(block)) continue
    if (block['type'] === 'text' && typeof block['text'] === 'string') {
      const text = block['text']
      content.push(text.length > COMPACT_TEXT_MAX_CHARS
        ? { type: 'text', text: `${text.slice(0, COMPACT_TEXT_MAX_CHARS)}…`, truncated: true, totalChars: text.length }
        : { type: 'text', text })
    } else if (block['type'] === 'toolCall') {
      const { id, name, arguments: args } = block
      const json = args === undefined ? undefined : JSON.stringify(args)
      content.push({
        type: 'toolCall',
        ...(id !== undefined ? { id } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(json === undefined ? {} : {
          arguments: json.length > COMPACT_TOOL_ARGS_MAX_CHARS
            ? {
                _summary: `${json.slice(0, COMPACT_TOOL_ARGS_MAX_CHARS)}…`, _truncated: true, _totalChars: json.length,
                // Preserve routing when a large call needs on-demand hydration by an answer view.
                ...(isObj(args) && typeof args.actionId === 'string' && args.actionId.length <= 256 && !args.describe && !args.discover
                  ? { actionId: args.actionId } : {}),
              }
            : args,
        }),
      })
    }
  }
  const { role, timestamp, durationMs, stopReason, errorMessage, usage } = message
  const tokens = isObj(usage) ? Object.fromEntries(
    ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].flatMap((key) =>
      typeof usage[key] === 'number' ? [[key, usage[key]]] : []),
  ) : undefined
  return {
    role, content,
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(tokens !== undefined ? { usage: tokens } : {}),
  }
}

function projectCompactToolResultMessage(message: unknown): unknown {
  if (!isObj(message) || (message['role'] !== 'toolResult' && message['role'] !== 'tool')) return message
  const { role, toolCallId, toolName, isError, timestamp, durationMs, content } = message
  const isPlain = isPlainTextContent(content)
  const rawText = isPlain ? combinedTextOf(content) : summarizeUnknownContent(content)
  const totalChars = rawText.length
  const truncated = totalChars > COMPACT_TOOL_RESULT_MAX_CHARS
  const result = {
    role,
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(isError !== undefined ? { isError } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
  if (isPlain && !truncated) return { ...result, content }
  let previewText = truncated ? `${rawText.slice(0, COMPACT_TOOL_RESULT_MAX_CHARS)}…` : rawText
  if (truncated) {
    const marker = ARTIFACT_LINE_RE.exec(rawText)?.[0]
    if (marker && !previewText.includes(marker)) previewText = `${previewText}\n${marker}`
  }
  return {
    ...result,
    content: typeof content === 'string' ? previewText : [{ type: 'text', text: previewText }],
    truncated: true, totalChars, totalLines: rawText === '' ? 0 : rawText.split('\n').length,
  }
}

export function projectCompactDetailEntry(entry: ConversationEntry): ConversationEntry | undefined {
  if (entry.kind === 'pi.system') return undefined
  if (entry.kind === 'helmx.input' && isObj(entry.data) && typeof entry.data['text'] === 'string') {
    const { model: _model, ...input } = entry
    const text = entry.data['text']
    return text.length > COMPACT_TEXT_MAX_CHARS
      ? { ...input, data: { ...entry.data, text: `${text.slice(0, COMPACT_TEXT_MAX_CHARS)}…`, truncated: true, totalChars: text.length } }
      : input
  }
  if (entry.kind === 'pi.assistant') return mapModel(entry, projectCompactAssistantMessage)
  if (entry.kind === 'pi.tool-result') return mapModel(entry, projectCompactToolResultMessage)
  return stripEntrySignatures(entry)
}

export const MAX_PUBLIC_ENTRY_BYTES = 64 * 1024

const entryBytes = (entry: ConversationEntry): number => Buffer.byteLength(JSON.stringify(entry))

function stripUserImages(message: unknown): unknown {
  if (!isObj(message) || message['role'] !== 'user' || !Array.isArray(message['content']) || !message['content'].some(isImageBlock)) return message
  return { ...message, content: message['content'].filter(block => !isImageBlock(block)) }
}

function projectPublicInput(entry: ConversationEntry, view: 'full' | 'compact'): ConversationEntry {
  // Attachments are already addressable by artifact ID in the input record.
  const projected = (view === 'compact' ? projectCompactDetailEntry(entry) : projectDetailEntry(mapModel(entry, stripUserImages)))!
  const totalBytes = entryBytes(projected)
  if (totalBytes <= MAX_PUBLIC_ENTRY_BYTES) return projected

  const { model: _model, ...input } = projected
  if (entryBytes(input) <= MAX_PUBLIC_ENTRY_BYTES) return input
  const { data, ...identity } = view === 'compact' ? input : projectCompactDetailEntry(input)!
  const source = isObj(data) ? data : {}
  const truncation = { truncated: true, totalBytes }
  const compactPreview = { ...identity, data: { ...source, ...truncation } }
  if (entryBytes(compactPreview) <= MAX_PUBLIC_ENTRY_BYTES) return compactPreview

  // Metadata may be large as well. Keep references within the wire budget in display order.
  const { id, text, origin, createdAt, whenBusy } = source
  const fields: Record<string, unknown> = {
    id: typeof id === 'string' && id.length <= 128 ? id : undefined,
    text: typeof text === 'string' ? text : '',
    origin: origin === 'agent' || origin === 'trigger' ? origin : 'human',
    createdAt: typeof createdAt === 'number' ? createdAt : undefined,
    whenBusy: whenBusy === 'steer' || whenBusy === 'followUp' || whenBusy === 'reject' ? whenBusy : undefined,
    ...truncation,
  }
  const preview = { ...identity, data: fields }
  for (const key of ['attachments', 'references', 'channel']) {
    if (source[key] === undefined) continue
    fields[key] = source[key]
    if (entryBytes(preview) > MAX_PUBLIC_ENTRY_BYTES) delete fields[key]
  }
  return preview
}

export function projectPublicEntry(entry: ConversationEntry, view: 'full' | 'compact' = 'full'): ConversationEntry | undefined {
  if (entry.kind === 'helmx.input' && isObj(entry.data) && typeof entry.data['text'] === 'string') return projectPublicInput(entry, view)

  const projected = view === 'compact' ? projectCompactDetailEntry(entry) : projectDetailEntry(entry)
  if (projected === undefined) return undefined
  const totalBytes = entryBytes(projected)
  if (totalBytes <= MAX_PUBLIC_ENTRY_BYTES) return projected

  const compact = view === 'compact' ? projected : projectCompactDetailEntry(entry)!
  const source = isObj(compact.data) ? compact.data : {}
  const truncation = { truncated: true, totalBytes }
  const paginationFields = entry.kind === 'helmx.rewind'
    ? { fromEntryId: source['fromEntryId'], throughEntryId: source['throughEntryId'] }
    : {}
  const { id, kind, taskId, createdAt, model } = compact
  const identity = { id, kind, ...(taskId !== undefined ? { taskId } : {}), ...(createdAt !== undefined ? { createdAt } : {}) }
  const data = { ...paginationFields, ...truncation }
  const preview = { ...identity, ...(model !== undefined ? { model } : {}), data }
  return entryBytes(preview) <= MAX_PUBLIC_ENTRY_BYTES ? preview : { ...identity, data }
}
