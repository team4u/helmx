import { pickDefinedFields, type ConversationLive, type QueuedConversationInput } from '@helmx/protocol'

const MAX_QUEUE_PREVIEW_ITEMS = 32
const QUEUE_ITEM_BYTES = 8 * 1024
const GENERATION_BYTES = 256 * 1024

// Stop counting before serializing a giant string or traversing the remainder of a large tool result.
function fitsJson(value: unknown, remaining: number): boolean {
  function visit(item: unknown, depth: number): boolean {
    if (remaining < 0 || depth > 64) return false
    if (typeof item === 'string') {
      if (item.length > remaining) return false
      remaining -= Buffer.byteLength(JSON.stringify(item))
    } else if (item !== null && typeof item === 'object') {
      remaining -= 2
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        const child = (item as Record<string, unknown>)[key]
        if (child === undefined) continue
        remaining -= 1
        if (!Array.isArray(item) && (!visit(key, depth + 1) || --remaining < 0)) return false
        if (!visit(child, depth + 1)) return false
      }
    } else remaining -= JSON.stringify(item)?.length ?? 4
    return remaining >= 0
  }
  return visit(value, 0)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// 固定字段已确保很小，这里直接序列化计量。
function fitsJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

function clip(text: string, maxChars: number, redact: (text: string) => string): string {
  if (text.length <= maxChars) return text
  if (text.length > 1024 * 1024) return '…'
  // Redact before slicing so a preview never exposes a partial credential.
  const safe = redact(text)
  if (safe.length <= maxChars) return safe
  const end = safe.charCodeAt(maxChars - 1)
  return `${safe.slice(0, end >= 0xd800 && end <= 0xdbff ? maxChars - 1 : maxChars)}…`
}

/** 卡片识别所需的最小元数据：只保留 renderer 标识，其余业务字段由完整读取补齐。 */
function previewMeta(meta: QueuedConversationInput['meta']): QueuedConversationInput['meta'] {
  if (!isPlainRecord(meta)) return undefined
  return typeof meta.renderer === 'string' && meta.renderer !== '' ? { renderer: meta.renderer } : undefined
}

function queuePreview(input: QueuedConversationInput, redact: (text: string) => string): QueuedConversationInput {
  if (fitsJson(input, QUEUE_ITEM_BYTES)) return input
  const { id, submissionId, createdAt, mode, origin, text, meta } = input
  // The submission ID addresses the durable input even when the original input ID came from the SDK.
  const base = { id: id.length <= 128 ? id : `submission:${submissionId}`, submissionId, createdAt, mode, origin }
  const identityMeta = previewMeta(meta)
  // 先计入固定字段，剩余预算才分给正文；超限预览必须显式标记，禁止被当成全文。
  const fixed = { ...base, ...(identityMeta !== undefined ? { meta: identityMeta } : {}), truncated: true as const }
  const remaining = QUEUE_ITEM_BYTES - fitsJsonBytes(fixed)
  return { ...fixed, text: clip(text, Math.max(0, Math.min(1024, remaining)), redact) }
}

/** Global live views carry bounded previews. History, submission actions and `conversations.queued_input` read the durable entry. */
export function boundLiveView(live: ConversationLive, redact: (text: string) => string): ConversationLive {
  const { conversationId, text, thinking, tools, generation, queuedInputs, updatedAt, rev } = live
  const queue = queuedInputs?.slice(-MAX_QUEUE_PREVIEW_ITEMS).map((input) => queuePreview(input, redact))
  if (fitsJson([text, thinking, tools, generation], GENERATION_BYTES)) {
    return { ...live, ...(queue !== undefined ? { queuedInputs: queue } : {}) }
  }
  return {
    conversationId, updatedAt, ...(rev !== undefined ? { rev } : {}), text: clip(text, 16 * 1024, redact),
    ...(thinking !== undefined ? { thinking: clip(thinking, 16 * 1024, redact) } : {}),
    tools: tools.slice(-128).map((tool) => ({
      callId: clip(tool.callId, 128, redact), toolName: clip(tool.toolName, 128, redact), status: tool.status,
      ...pickDefinedFields(tool, 'startedAt', 'lastOutputAt'),
    })),
    ...(generation !== undefined ? { generation: { taskId: generation.taskId, attempt: generation.attempt, ...(generation.model && fitsJson(generation.model, 1024) ? { model: generation.model } : {}) } } : {}),
    ...(queue !== undefined ? { queuedInputs: queue } : {}),
  }
}
