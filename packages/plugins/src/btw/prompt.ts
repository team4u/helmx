/**
 * Pure prompt construction and timeline-entry extraction helpers for `builtin:btw`.
 */
import { isJsonObject, type ConversationEntry } from '@helmx/protocol'
import {
  BTW_MAX_ERROR_CHARS,
  BTW_MAX_TOOL_SUMMARY_CHARS,
  type BtwToolCallSummary,
  type BtwUsageSummary,
} from './contracts.js'

export const BTW_PLAN_MODE_SECTION_ID = 'btw.plan-mode' as const
export const BTW_PLAN_MODE_SECTION = [
  '<btw_plan_mode>',
  'The parent conversation is in READ-ONLY Plan Mode. Only read-only inspection is allowed in this /btw query.',
  'Use `read`, `read_artifact`, and `load_skill` for inspection; use `bash` and `run_action` strictly for read-only observation/queries. Never edit workspace files, write artifacts, mutate host/external state, or run non-idempotent actions.',
  '</btw_plan_mode>',
].join('\n')

/** Stateful host UI tools that must never be invoked from an ephemeral `/btw` side turn. */
export const BTW_DISALLOWED_SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'update_steps',
  'plan_save',
  'plan_propose',
])

/** Build the single-turn prompt sent into the ephemeral `#btw` fork. */
export function buildBtwPrompt(question: string): string {
  return [
    '<btw_ephemeral_side_question>',
    'This is an ephemeral one-shot `/btw` side question running alongside the main conversation. This temporary branch will be discarded immediately after your response.',
    '- Answer concisely and directly in the user’s language.',
    '- You have tool access when you need to verify code, files, or runtime state, but treat this as a side query: do NOT modify repository files or alter main task state unless the question explicitly asks you to.',
    '- NEVER call interactive/stateful host UI tools (`ask_user`, `update_steps`, `plan_save`, `plan_propose`).',
    '</btw_ephemeral_side_question>',
    '',
    question.trim(),
  ].join('\n')
}

/** Return entries occurring strictly after `baselineEntryId` (or all entries when `undefined`). */
export function sliceEntriesAfterBaseline(
  entries: ReadonlyArray<ConversationEntry>,
  baselineEntryId: string | undefined,
): { found: boolean; entries: ConversationEntry[] } {
  if (baselineEntryId === undefined) {
    return { found: true, entries: [...entries] }
  }
  const idx = entries.findIndex((entry) => entry.id === baselineEntryId)
  if (idx === -1) {
    return { found: false, entries: [...entries] }
  }
  return { found: true, entries: entries.slice(idx + 1) }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function summarizeToolResultContent(content: unknown, redact: (text: string) => string): string | undefined {
  let raw = ''
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (!isJsonObject(block)) continue
      if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].trim() !== '') {
        parts.push(block['text'])
      }
    }
    raw = parts.join(' ')
  }
  const collapsed = redact(raw).replace(/\s+/g, ' ').trim()
  if (collapsed === '') return undefined
  return truncateText(collapsed, BTW_MAX_TOOL_SUMMARY_CHARS)
}

function addUsage(acc: BtwUsageSummary, rawUsage: unknown): boolean {
  if (!isJsonObject(rawUsage)) return false
  let touched = false
  const addField = (key: keyof BtwUsageSummary): void => {
    const v = rawUsage[key]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return
    const rounded = Math.round(v)
    if (!Number.isSafeInteger(rounded)) return
    acc[key] = (acc[key] ?? 0) + rounded
    touched = true
  }
  addField('input')
  addField('output')
  addField('cacheRead')
  addField('cacheWrite')
  addField('totalTokens')
  return touched
}

/** Merge incoming tool-call updates in encounter order by `callId`. */
export function mergeToolCalls(
  existing: ReadonlyArray<BtwToolCallSummary>,
  updates: ReadonlyArray<BtwToolCallSummary>,
): BtwToolCallSummary[] {
  if (updates.length === 0) return existing.map((t) => ({ ...t }))
  const out = existing.map((t) => ({ ...t }))
  const indexById = new Map<string, number>()
  out.forEach((item, index) => {
    indexById.set(item.callId, index)
  })
  for (const item of updates) {
    const prevIdx = indexById.get(item.callId)
    if (prevIdx === undefined) {
      indexById.set(item.callId, out.length)
      out.push({ ...item })
      continue
    }
    const prev = out[prevIdx]!
    out[prevIdx] = {
      callId: item.callId,
      name: item.name !== '' && item.name !== '(unknown tool)' ? item.name : prev.name,
      status: item.status === 'done' || item.status === 'error' ? item.status : prev.status,
      ...(item.summary !== undefined
        ? { summary: item.summary }
        : prev.summary !== undefined
          ? { summary: prev.summary }
          : {}),
    }
  }
  return out
}

/** Extract delta tool-call updates from one `ConversationEntry` (`pi.assistant` or `pi.tool-result`). */
export function extractEntryToolUpdates(
  entry: ConversationEntry,
  redact: (text: string) => string,
): BtwToolCallSummary[] {
  if (!Array.isArray(entry.model)) return []
  const updates: BtwToolCallSummary[] = []

  if (entry.kind === 'pi.assistant') {
    for (let mi = 0; mi < entry.model.length; mi++) {
      const msg = entry.model[mi]
      if (!isJsonObject(msg) || msg['role'] !== 'assistant') continue
      const stopReason = msg['stopReason']
      if (stopReason === 'error' || stopReason === 'aborted') continue
      const content = msg['content']
      if (!Array.isArray(content)) continue
      for (let bi = 0; bi < content.length; bi++) {
        const block = content[bi]
        if (!isJsonObject(block)) continue
        const type = block['type']
        if (type !== 'toolCall' && type !== 'tool_use') continue
        const callId =
          typeof block['id'] === 'string' && block['id'] !== ''
            ? block['id']
            : typeof block['callId'] === 'string' && block['callId'] !== ''
              ? block['callId']
              : `${entry.id}:${mi}:${bi}`
        const name = typeof block['name'] === 'string' && block['name'] !== '' ? block['name'] : '(unknown tool)'
        updates.push({ callId, name, status: 'running' })
      }
    }
    return updates
  }

  if (entry.kind === 'pi.tool-result') {
    for (let mi = 0; mi < entry.model.length; mi++) {
      const msg = entry.model[mi]
      if (!isJsonObject(msg)) continue
      if (msg['role'] !== 'toolResult' && msg['role'] !== 'tool') continue
      const callId =
        typeof msg['toolCallId'] === 'string' && msg['toolCallId'] !== ''
          ? msg['toolCallId']
          : `${entry.id}:${mi}`
      const name = typeof msg['toolName'] === 'string' && msg['toolName'] !== '' ? msg['toolName'] : '(unknown tool)'
      const summary = summarizeToolResultContent(msg['content'], redact)
      updates.push({
        callId,
        name,
        status: msg['isError'] === true ? 'error' : 'done',
        ...(summary !== undefined ? { summary } : {}),
      })
    }
  }

  return updates
}

export interface ExtractedBtwTurnSnapshot {
  answer: string
  toolCalls: BtwToolCallSummary[]
  usage?: BtwUsageSummary
  error?: string
}

/**
 * Extract redacted answer text, tool calls, accumulated usage, and trailing error text
 * purely from the `#btw` turn's own post-baseline timeline entries.
 */
export function extractBtwTurnSnapshot(
  turnEntries: ReadonlyArray<ConversationEntry>,
  redact: (text: string) => string,
): ExtractedBtwTurnSnapshot {
  const answerChunks: string[] = []
  let toolCalls: BtwToolCallSummary[] = []
  const usageAcc: BtwUsageSummary = {}
  let hasUsage = false
  let lastFailedMessage: string | undefined

  for (const entry of turnEntries) {
    if (entry.kind === 'pi.tool-result') {
      toolCalls = mergeToolCalls(toolCalls, extractEntryToolUpdates(entry, redact))
      continue
    }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue

    toolCalls = mergeToolCalls(toolCalls, extractEntryToolUpdates(entry, redact))

    for (const msg of entry.model) {
      if (!isJsonObject(msg) || msg['role'] !== 'assistant') continue
      if (addUsage(usageAcc, msg['usage'])) {
        hasUsage = true
      }
      const stopReason = msg['stopReason']
      if (stopReason === 'error' || stopReason === 'aborted') {
        const rawErr = typeof msg['errorMessage'] === 'string' ? msg['errorMessage'].trim() : ''
        if (rawErr !== '') {
          lastFailedMessage = truncateText(redact(rawErr), BTW_MAX_ERROR_CHARS)
        }
        continue
      }
      const content = msg['content']
      if (!Array.isArray(content)) continue
      const texts: string[] = []
      for (const block of content) {
        if (!isJsonObject(block)) continue
        if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
          texts.push(block['text'])
        }
      }
      if (texts.length > 0) {
        answerChunks.push(redact(texts.join('\n')))
      }
    }
  }

  return {
    answer: answerChunks.join('\n\n').trim(),
    toolCalls,
    ...(hasUsage ? { usage: usageAcc } : {}),
    ...(lastFailedMessage !== undefined ? { error: lastFailedMessage } : {}),
  }
}
