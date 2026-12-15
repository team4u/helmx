/**
 * Conversation context usage estimation (pure functions aligned with pi-agent 1.5.2 `getContextUsage` /
 * `estimateProjectedContextTokens` / `estimateTokens` chars/4 semantics).
 */
import type { ContextView } from '@earendil-works/pi-durable'
import { getCurrentSystemMessage, type Message } from '@earendil-works/pi-ai'
import { calculateContextTokens } from '@earendil-works/pi-ai/utils/estimate'
import type { ConversationContextUsage } from '@helmx/protocol'

type MeasuredAssistant = { role: 'assistant'; usage: Parameters<typeof calculateContextTokens>[0] }
interface ContextUsageEstimate { tokens: number | null }

export interface LiveCompactionShape { taskId: number; trigger: string; blocking: boolean }
export interface LiveCompactionFailureShape { taskId: number; trigger: string; error: string }
interface LiveCompactionStateShape { compactions?: LiveCompactionShape[]; compactionFailure?: LiveCompactionFailureShape }

const ESTIMATED_IMAGE_CHARS = 4800

export function textAndImageContentChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const raw of content) {
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as { type?: unknown; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string' && block.text) chars += block.text.length
    else if (block.type === 'image') chars += ESTIMATED_IMAGE_CHARS
  }
  return chars
}

export function estimateMessageChars(message: Message): number {
  switch (message.role) {
    case 'system': {
      let chars = textAndImageContentChars(message.content)
      if (message.sections !== undefined) for (const s of Object.values(message.sections)) if (s) chars += s.length
      if (message.toolsAdded !== undefined) chars += JSON.stringify(message.toolsAdded).length
      return chars
    }
    case 'user':
    case 'toolResult':
      return textAndImageContentChars(message.content)
    case 'assistant': {
      let chars = 0
      for (const block of message.content) {
        if (block.type === 'text') chars += block.text.length
        else if (block.type === 'thinking') chars += block.thinking.length
        else if (block.type === 'toolCall') chars += block.name.length + JSON.stringify(block.arguments).length
      }
      return chars
    }
  }
  return 0
}

export const estimateTokens = (message: Message): number => Math.ceil(estimateMessageChars(message) / 4)

function isValidMeasuredAssistant(message: unknown): message is MeasuredAssistant {
  if (message === null || typeof message !== 'object') return false
  const m = message as { role?: unknown; usage?: unknown; stopReason?: unknown }
  if (m.role !== 'assistant' || m.usage === null || typeof m.usage !== 'object') return false
  if (m.stopReason === 'aborted' || m.stopReason === 'error') return false
  return calculateContextTokens(m.usage as Parameters<typeof calculateContextTokens>[0]) > 0
}

export function estimateContextUsage(view: ContextView): ContextUsageEstimate {
  const head = view.head
  const headBoundary = head?.id ?? Number.NEGATIVE_INFINITY
  let latestEditBoundary = Number.NEGATIVE_INFINITY
  for (const entry of view.entries) {
    if (entry.edits !== undefined && entry.edits.length > 0 && entry.id > latestEditBoundary) latestEditBoundary = entry.id
  }
  const trustBoundary = Math.max(headBoundary, latestEditBoundary)

  let postHeadValidAssistant = false
  let anchor: MeasuredAssistant | undefined
  for (let i = view.entries.length - 1; i >= 0; i -= 1) {
    const entry = view.entries[i]!
    if (entry.id <= headBoundary) continue
    let entryAnchor: MeasuredAssistant | undefined
    for (const message of view.contributions[i]!) {
      if (isValidMeasuredAssistant(message)) { postHeadValidAssistant = true; entryAnchor = message }
    }
    if (anchor === undefined && entryAnchor !== undefined && entry.id > trustBoundary) anchor = entryAnchor
  }
  if (head?.kind === 'pi.compaction' && !postHeadValidAssistant) return { tokens: null }

  const anchorIndex = anchor === undefined ? -1 : view.messages.lastIndexOf(anchor as Message)
  if (anchor !== undefined && anchorIndex >= 0) {
    let tokens = calculateContextTokens(anchor.usage)
    for (const message of view.messages.slice(anchorIndex + 1)) tokens += estimateTokens(message)
    return { tokens }
  }
  const currentSystem = getCurrentSystemMessage(view.messages)
  let tokens = currentSystem === undefined ? 0 : estimateTokens(currentSystem)
  for (const message of view.messages) if (message.role !== 'system') tokens += estimateTokens(message)
  return { tokens }
}

export function compactionLiveKeyOf(live: LiveCompactionStateShape | undefined): string {
  if (live === undefined) return ''
  return JSON.stringify([
    (live.compactions ?? []).map((c) => [c.taskId, c.trigger, c.blocking === true]),
    live.compactionFailure !== undefined
      ? [live.compactionFailure.taskId, live.compactionFailure.trigger, live.compactionFailure.error]
      : null,
  ])
}

export const compactingOf = (compactions: readonly LiveCompactionShape[] | undefined): boolean | undefined =>
  compactions !== undefined && compactions.length > 0 ? true : undefined

export function compactionFailureNoticeOf(failure: LiveCompactionFailureShape, redact: (text: string) => string): string {
  const error = redact(failure.error ?? '').trim().slice(0, 400)
  return error === ''
    ? `${failure.trigger}-triggered context compaction failed (no error details)`
    : `${failure.trigger}-triggered context compaction failed: ${error}`
}

export function assembleContextUsage(parts: { estimate: ContextUsageEstimate; contextWindow?: number; compacting?: boolean }): ConversationContextUsage {
  return {
    tokens: parts.estimate.tokens,
    ...(parts.contextWindow !== undefined ? { contextWindow: parts.contextWindow } : {}),
    ...(parts.compacting !== undefined ? { compacting: parts.compacting } : {}),
  }
}

export const contextUsageKeyOf = (usage: ConversationContextUsage | undefined): string =>
  usage === undefined ? '' : JSON.stringify([usage.tokens, usage.contextWindow ?? null, usage.compacting ?? null])
