/**
 * Pure non-system cursor hashing, 4-way ACP session routing, 32 KiB history handoff formatting,
 * and <= 2 KiB LLM-switchback workspace summary builder for `builtin:acp`.
 */
import { createHash } from 'node:crypto'
import type { AssistantMessage, ImageContent, Message, TextContent, ThinkingContent, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import { compareCodeUnit, type ExternalTurnToolStep } from '@helmx/protocol'
import type { AcpConversationBinding, AcpTurnTrace } from './session-doc-types.js'

export const ACP_HANDOFF_BUDGET_BYTES = 32 * 1024
export const ACP_SESSION_CONTEXT_BUDGET_BYTES = 8 * 1024
export const ACP_TURN_CONSTRAINTS_BUDGET_BYTES = 4 * 1024
export const ACP_HANDOFF_TOOL_RESULT_MAX_BYTES = 1536
export const ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES = 300
export const ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES = 2 * 1024
export const ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES = 3 * 1024

const GENERIC_READ_ONLY_CONSTRAINT = [
  '<read_only_mode>',
  'This conversation is currently in READ-ONLY mode. Inspect and analyze only: do NOT edit, write, or delete workspace files, run mutating shell commands, create git commits, or mutate external state until read-only mode is lifted.',
  '</read_only_mode>',
].join('\n')

export type NonSystemMessage = Exclude<Message, { role: 'system' }>

export const extractNonSystemMessages = (messages: readonly Message[]): NonSystemMessage[] =>
  messages.filter((m): m is NonSystemMessage => m.role !== 'system')

/** Extract currently active leading/patched system sections (`role === 'system'`) from transcript messages. */
export function extractSystemSections(messages: readonly Message[]): Map<string, string> {
  const sections = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role !== 'system') continue
    const raw = (msg as { sections?: unknown }).sections
    if (!raw || typeof raw !== 'object') continue
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && typeof (item as { text?: unknown }).text === 'string') {
          sections.set((item as { id: string }).id, (item as { text: string }).text)
        }
      }
      continue
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (value === null) sections.delete(key)
      else if (typeof value === 'string') sections.set(key, value)
    }
  }
  return sections
}

const sha256Hex = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex')
const utf8Len = (text: string): number => Buffer.byteLength(text, 'utf8')

function canonicalizeContentBlock(block: TextContent | ThinkingContent | ImageContent | ToolCall): unknown {
  if (block.type === 'text') return { type: 'text', text: block.text }
  if (block.type === 'thinking') return { type: 'thinking', thinking: block.thinking }
  if (block.type === 'image') return { type: 'image', mimeType: block.mimeType, dataSha256: sha256Hex(block.data) }
  if (block.type === 'toolCall') return { type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments }
  return { type: 'unknown' }
}

function canonicalizeMessage(msg: NonSystemMessage): unknown {
  if (msg.role === 'user') {
    const content = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content.map(canonicalizeContentBlock)
    return { role: 'user', content }
  }
  if (msg.role === 'assistant') {
    const asst = msg as AssistantMessage
    return { role: 'assistant', stopReason: asst.stopReason, content: asst.content.map(canonicalizeContentBlock) }
  }
  const tr = msg as ToolResultMessage
  return { role: 'toolResult', toolCallId: tr.toolCallId, toolName: tr.toolName, isError: tr.isError, content: tr.content.map(canonicalizeContentBlock) }
}

/** Compute deterministic SHA-256 hex digest over the first `count` non-system messages. */
export function computeNonSystemPrefixHash(nonSystem: readonly NonSystemMessage[], count: number = nonSystem.length): string {
  const h = createHash('sha256')
  const limit = Math.max(0, Math.min(count, nonSystem.length))
  h.update(`v1:${limit}\n`, 'utf8')
  for (let i = 0; i < limit; i += 1) h.update(`${JSON.stringify(canonicalizeMessage(nonSystem[i]!))}\n`, 'utf8')
  return h.digest('hex')
}

export function splitTrailingUserMessages(nonSystem: readonly NonSystemMessage[]): {
  prior: NonSystemMessage[]
  currentUsers: UserMessage[]
} {
  let splitIdx = nonSystem.length
  while (splitIdx > 0 && nonSystem[splitIdx - 1]!.role === 'user') splitIdx -= 1
  return { prior: nonSystem.slice(0, splitIdx), currentUsers: nonSystem.slice(splitIdx) as UserMessage[] }
}

function sliceUtf8Edge(text: string, maxBytes: number, fromEnd: boolean): string {
  if (maxBytes <= 0) return ''
  if (utf8Len(text) <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    if (fromEnd) {
      const mid = Math.floor((lo + hi) / 2)
      if (utf8Len(text.slice(mid)) <= maxBytes) hi = mid
      else lo = mid + 1
    } else {
      const mid = Math.ceil((lo + hi) / 2)
      if (utf8Len(text.slice(0, mid)) <= maxBytes) lo = mid
      else hi = mid - 1
    }
  }
  if (fromEnd) {
    if (hi < text.length && text.charCodeAt(hi) >= 0xdc00 && text.charCodeAt(hi) <= 0xdfff) hi += 1
    return text.slice(hi)
  }
  if (lo > 0 && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff) lo -= 1
  return text.slice(0, lo)
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Len(text) <= maxBytes) return text
  const suffix = '...[truncated]'
  const suffixBytes = utf8Len(suffix)
  return maxBytes <= suffixBytes ? sliceUtf8Edge(text, maxBytes, false) : `${sliceUtf8Edge(text, maxBytes - suffixBytes, false)}${suffix}`
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Len(text) <= maxBytes) return text
  const prefix = '...[earlier output omitted]...\n'
  const prefixBytes = utf8Len(prefix)
  return maxBytes <= prefixBytes ? sliceUtf8Edge(text, maxBytes, true) : `${prefix}${sliceUtf8Edge(text, maxBytes - prefixBytes, true)}`
}

function truncateUtf8HeadTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Len(text) <= maxBytes) return text
  const marker = '\n...[omitted middle of tool output]...\n'
  const markerBytes = utf8Len(marker)
  if (maxBytes <= markerBytes + 16) return truncateUtf8(text, maxBytes)
  const available = maxBytes - markerBytes
  const headBytes = Math.ceil(available * 0.6)
  return `${sliceUtf8Edge(text, headBytes, false)}${marker}${sliceUtf8Edge(text, available - headBytes, true)}`
}

export interface ResolvedExternalAgentContextContribution {
  readonly pluginId: string
  readonly id: string
  readonly priority?: number
  readonly coversReadOnly?: boolean
  readonly text: string
}

function sortExternalAgentContextContributions(
  contributions: readonly ResolvedExternalAgentContextContribution[],
): ResolvedExternalAgentContextContribution[] {
  return [...contributions].sort((a, b) => {
    const pa = typeof a.priority === 'number' && Number.isFinite(a.priority) ? a.priority : 0
    const pb = typeof b.priority === 'number' && Number.isFinite(b.priority) ? b.priority : 0
    return pb !== pa ? pb - pa : compareCodeUnit(a.pluginId, b.pluginId) || compareCodeUnit(a.id, b.id)
  })
}

function fitPartsWithinUtf8Budget(parts: readonly string[], budgetBytes: number, sep = '\n\n'): string {
  if (parts.length === 0 || budgetBytes <= 0) return ''
  const joinedAll = parts.join(sep)
  if (utf8Len(joinedAll) <= budgetBytes) return joinedAll

  const usable = Math.max(0, budgetBytes - utf8Len(sep) * (parts.length - 1))
  if (usable <= 0) return truncateUtf8(parts[0]!, budgetBytes)

  const byteLengths = parts.map(utf8Len)
  const fitted: string[] = new Array(parts.length).fill('')
  const done = new Array(parts.length).fill(false)
  let remainingBudget = usable
  let remainingCount = parts.length

  for (let progressed = true; progressed && remainingCount > 0; ) {
    progressed = false
    const share = Math.floor(remainingBudget / remainingCount)
    for (let i = 0; i < parts.length; i += 1) {
      if (!done[i] && byteLengths[i]! <= share) {
        fitted[i] = parts[i]!
        remainingBudget -= byteLengths[i]!
        remainingCount -= 1
        done[i] = progressed = true
      }
    }
  }
  if (remainingCount > 0) {
    const share = Math.floor(remainingBudget / remainingCount)
    for (let i = 0; i < parts.length; i += 1) if (!done[i]) fitted[i] = truncateUtf8(parts[i]!, share)
  }

  const nonEmpty = fitted.filter(Boolean)
  return truncateUtf8(nonEmpty.length > 0 ? nonEmpty.join(sep) : parts[0]!, budgetBytes)
}

export interface BuildAcpSessionContextOptions {
  readonly profileSystemPrompt?: string
  readonly contributions?: readonly ResolvedExternalAgentContextContribution[]
  readonly redact?: (text: string) => string
  readonly budgetBytes?: number
}

/** Package `<= 8 KiB` `<helmx_session_context>` prefix injected ONLY on a fresh `session/new` open. */
export function buildAcpSessionContextPrefix(opts: BuildAcpSessionContextOptions): string | undefined {
  const redact = opts.redact ?? ((s: string) => s)
  const openTag = '<helmx_session_context>\n'
  const closeTag = '\n</helmx_session_context>'
  const innerBudget = Math.max(0, (opts.budgetBytes ?? ACP_SESSION_CONTEXT_BUDGET_BYTES) - utf8Len(openTag + closeTag))
  if (innerBudget <= 0) return undefined

  const parts: string[] = []
  if (opts.profileSystemPrompt !== undefined) {
    const clean = redact(opts.profileSystemPrompt.trim()).trim()
    if (clean !== '') parts.push(`<profile_instructions>\n${clean}\n</profile_instructions>`)
  }
  if (opts.contributions?.length) {
    for (const item of sortExternalAgentContextContributions(opts.contributions)) {
      const clean = redact(item.text).trim()
      if (clean !== '') parts.push(clean)
    }
  }
  if (parts.length === 0) return undefined
  const finalInner = fitPartsWithinUtf8Budget(parts, innerBudget)
  return finalInner.trim() !== '' ? `${openTag}${finalInner}${closeTag}` : undefined
}

export const computeSessionContextHash = (prefix: string | undefined): string => sha256Hex(prefix ?? '')

export interface BuildAcpTurnConstraintsOptions {
  readonly contributions?: readonly ResolvedExternalAgentContextContribution[]
  readonly readOnly: boolean
  readonly redact?: (text: string) => string
  readonly budgetBytes?: number
}

/** Package per-turn constraints (`<= 4 KiB`) prepended to the current turn's prompt blocks. */
export function buildAcpTurnConstraints(opts: BuildAcpTurnConstraintsOptions): string | undefined {
  const redact = opts.redact ?? ((s: string) => s)
  const budgetBytes = opts.budgetBytes ?? ACP_TURN_CONSTRAINTS_BUDGET_BYTES
  if (budgetBytes <= 0) return undefined

  const parts: string[] = []
  let readOnlyCovered = false
  if (opts.contributions?.length) {
    for (const item of sortExternalAgentContextContributions(opts.contributions)) {
      const clean = redact(item.text).trim()
      if (clean === '') continue
      parts.push(clean)
      if (item.coversReadOnly === true) readOnlyCovered = true
    }
  }
  if (opts.readOnly && !readOnlyCovered) parts.unshift(GENERIC_READ_ONLY_CONSTRAINT)
  if (parts.length === 0) return undefined
  const bounded = fitPartsWithinUtf8Budget(parts, budgetBytes)
  return bounded.trim() !== '' ? bounded : undefined
}

function summarizeStepTarget(
  input: unknown,
  redact: (text: string) => string,
  keys: readonly string[],
  maxLen: number,
  fallbackJson = false,
): string {
  if (input === undefined || input === null) return ''
  let raw = ''
  if (typeof input === 'string') {
    raw = input
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>
    for (const key of keys) {
      if (typeof obj[key] === 'string' && (obj[key] as string).trim() !== '') {
        raw = obj[key] as string
        break
      }
    }
    if (raw === '' && fallbackJson) {
      try {
        raw = JSON.stringify(obj)
      } catch {
        raw = ''
      }
    }
  } else if (fallbackJson) {
    try {
      raw = JSON.stringify(input)
    } catch {
      raw = String(input)
    }
  }
  if (raw === '') return ''
  const clean = redact(raw).replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  return !fallbackJson && clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean.slice(0, maxLen)
}

const EXEC_TARGET_KEYS = ['command', 'path', 'file', 'pattern', 'query', 'actionId', 'title'] as const
const SUMMARY_TARGET_KEYS = ['command', 'path', 'title', 'pattern', 'query', 'actionId'] as const

function formatExecutedStepsLine(
  trace: AcpTurnTrace,
  redact: (text: string) => string,
  maxBytes: number = ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES,
): string | undefined {
  if (trace.toolSteps.length === 0) return undefined
  const entries: string[] = []
  for (const step of trace.toolSteps) {
    const name = redact(step.toolName || step.callId).replace(/\s+/g, ' ').trim().slice(0, 40)
    if (!name) continue
    const target = summarizeStepTarget(step.input, redact, EXEC_TARGET_KEYS, 60)
    entries.push(target ? `${name}(${target})` : name)
  }
  if (entries.length === 0) return undefined

  const prefix = '[Executed: '
  const suffix = ']'
  const full = `${prefix}${entries.join(', ')}${suffix}`
  if (utf8Len(full) <= maxBytes) return full

  const chosen: string[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const remaining = entries.length - (i + 1)
    const candidate = `${prefix}${[...chosen, entries[i]!].join(', ')}${remaining > 0 ? `, +${remaining} more` : ''}${suffix}`
    if (utf8Len(candidate) <= maxBytes) chosen.push(entries[i]!)
    else break
  }
  if (chosen.length === 0) {
    return `${prefix}${truncateUtf8(entries[0]!, Math.max(0, maxBytes - utf8Len(prefix + suffix)))}${suffix}`
  }
  const omitted = entries.length - chosen.length
  return `${prefix}${chosen.join(', ')}${omitted > 0 ? `, +${omitted} more` : ''}${suffix}`
}

function formatMessageForHandoff(
  msg: NonSystemMessage,
  opts?: { matchedTrace?: AcpTurnTrace; redact?: (text: string) => string },
): string {
  const redact = opts?.redact ?? ((s: string) => s)
  if (msg.role === 'user') {
    const body =
      typeof msg.content === 'string'
        ? msg.content
        : msg.content
            .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? `[image attachment: ${b.mimeType}]` : ''))
            .filter(Boolean)
            .join('\n')
    return `[User]\n${body}`
  }
  if (msg.role === 'assistant') {
    const parts = msg.content
      .map((b) => (b.type === 'text' && b.text.trim() !== '' ? b.text : b.type === 'toolCall' ? `[called tool: ${b.name}]` : ''))
      .filter(Boolean)
    const body = parts.length > 0 ? parts.join('\n') : `(assistant ${msg.stopReason})`
    const executedLine = opts?.matchedTrace ? formatExecutedStepsLine(opts.matchedTrace, redact) : undefined
    return executedLine ? `[Assistant]\n${body}\n${executedLine}` : `[Assistant]\n${body}`
  }
  const rawBody = msg.content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? `[image output: ${b.mimeType}]` : ''))
    .filter(Boolean)
    .join('\n')
  const header = `[ToolResult: ${msg.toolName} (${msg.isError ? 'error' : 'ok'})]\n`
  const headerBytes = utf8Len(header)
  return headerBytes >= ACP_HANDOFF_TOOL_RESULT_MAX_BYTES
    ? truncateUtf8(`${header}${rawBody}`, ACP_HANDOFF_TOOL_RESULT_MAX_BYTES)
    : `${header}${truncateUtf8HeadTail(rawBody, ACP_HANDOFF_TOOL_RESULT_MAX_BYTES - headerBytes)}`
}

export interface BuildConversationHistoryHandoffOptions {
  readonly archivedTurns?: readonly AcpTurnTrace[]
  readonly redact?: (text: string) => string
}

/** Format prior non-system messages into a `<conversation_history_handoff>` block strictly bounded by `budgetBytes` (default 32 KiB). */
export function buildConversationHistoryHandoff(
  priorNonSystem: readonly NonSystemMessage[],
  budgetBytes: number = ACP_HANDOFF_BUDGET_BYTES,
  options?: BuildConversationHistoryHandoffOptions,
): string | undefined {
  if (priorNonSystem.length === 0) return undefined
  const openTag = '<conversation_history_handoff>\n'
  const closeTag = '\n</conversation_history_handoff>'
  const innerBudget = Math.max(0, budgetBytes - utf8Len(openTag + closeTag))
  if (innerBudget <= 0) return undefined

  const byTurnId = new Map<string, AcpTurnTrace>()
  const byTimestamp = new Map<number, AcpTurnTrace>()
  for (const trace of options?.archivedTurns ?? []) {
    byTurnId.set(trace.turnId, trace)
    byTimestamp.set(trace.assistantTimestamp, trace)
  }

  const formatted = priorNonSystem.map((m) => {
    let matchedTrace: AcpTurnTrace | undefined
    if (m.role === 'assistant' && (byTurnId.size > 0 || byTimestamp.size > 0)) {
      const asst = m as AssistantMessage
      if (typeof asst.responseId === 'string' && asst.responseId !== '') matchedTrace = byTurnId.get(asst.responseId)
      if (!matchedTrace && typeof asst.timestamp === 'number') matchedTrace = byTimestamp.get(asst.timestamp)
    }
    return formatMessageForHandoff(m, {
      ...(matchedTrace ? { matchedTrace } : {}),
      ...(options?.redact ? { redact: options.redact } : {}),
    })
  })
  const sep = '\n\n'
  const joinedAll = formatted.join(sep)
  if (utf8Len(joinedAll) <= innerBudget) return `${openTag}${joinedAll}${closeTag}`
  if (formatted.length === 1) return `${openTag}${truncateUtf8(formatted[0]!, innerBudget)}${closeTag}`

  const sepBytes = utf8Len(sep)
  const omissionMarker = (omitted: number) =>
    `... [${omitted} intermediate message${omitted === 1 ? '' : 's'} omitted to fit 32 KiB handoff budget] ...`
  const availableForItems = Math.max(0, innerBudget - utf8Len(omissionMarker(priorNonSystem.length)) - sepBytes * 2)

  const headTarget = Math.floor(availableForItems * 0.35)
  const headItems: string[] = []
  let headBytes = 0
  let headIdx = 0
  while (headIdx < formatted.length - 1) {
    const item = formatted[headIdx]!
    const itemBytes = utf8Len(item) + (headItems.length > 0 ? sepBytes : 0)
    if (headBytes + itemBytes > headTarget) {
      if (headItems.length === 0 && headTarget > 64) {
        headItems.push(truncateUtf8(item, headTarget))
        headBytes = utf8Len(headItems[0]!)
        headIdx += 1
      }
      break
    }
    headItems.push(item)
    headBytes += itemBytes
    headIdx += 1
  }

  const tailBudget = Math.max(0, availableForItems - headBytes)
  const tailItems: string[] = []
  let tailBytes = 0
  let tailIdx = formatted.length - 1
  while (tailIdx >= headIdx) {
    const item = formatted[tailIdx]!
    const itemBytes = utf8Len(item) + (tailItems.length > 0 ? sepBytes : 0)
    if (tailBytes + itemBytes > tailBudget) {
      if (tailItems.length === 0 && tailBudget > 64) {
        tailItems.unshift(truncateUtf8(item, tailBudget))
        tailBytes = utf8Len(tailItems[0]!)
        tailIdx -= 1
      }
      break
    }
    tailItems.unshift(item)
    tailBytes += itemBytes
    tailIdx -= 1
  }

  const omitted = Math.max(0, tailIdx - headIdx + 1)
  const parts = [
    ...(headItems.length > 0 ? [headItems.join(sep)] : []),
    ...(omitted > 0 ? [omissionMarker(omitted)] : []),
    ...(tailItems.length > 0 ? [tailItems.join(sep)] : []),
  ]
  return `${openTag}${truncateUtf8(parts.join(sep), innerBudget)}${closeTag}`
}

export interface BuildSteeredTurnContextOptions {
  readonly interruptedUsers: readonly UserMessage[]
  readonly partialAssistantText?: string
  readonly toolSteps?: readonly ExternalTurnToolStep[]
  readonly redact?: (text: string) => string
  readonly budgetBytes?: number
}

function extractUserPreviewText(users: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const user of users) {
    if (typeof user.content === 'string') {
      if (user.content.trim() !== '') parts.push(user.content.trim())
      continue
    }
    for (const block of user.content) {
      if (block.type === 'text' && block.text.trim() !== '') parts.push(block.text.trim())
      else if (block.type === 'image') parts.push(`[image attachment: ${block.mimeType}]`)
    }
  }
  return parts.join('\n').trim()
}

/** Build a strictly bounded (`<= 3 KiB`) `<steered_turn_context>` block summarizing the interrupted segment. */
export function buildSteeredTurnContextPrefix(opts: BuildSteeredTurnContextOptions): string | undefined {
  const redact = opts.redact ?? ((s: string) => s)
  const openTag =
    '<steered_turn_context>\nThe previous in-flight response was interrupted by a new user steering instruction below. Summary of the interrupted segment:\n'
  const closeTag = '\n</steered_turn_context>'
  const innerBudget = Math.max(0, (opts.budgetBytes ?? ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES) - utf8Len(openTag + closeTag))
  if (innerBudget <= 0) return undefined

  const sections: string[] = []
  const rawUserPreview = extractUserPreviewText(opts.interruptedUsers)
  if (rawUserPreview) {
    const cleanReq = redact(rawUserPreview).replace(/\r\n/g, '\n').trim()
    if (cleanReq) {
      sections.push(`Original request:\n${truncateUtf8(cleanReq, Math.max(64, Math.min(768, Math.floor(innerBudget * 0.35))))}`)
    }
  }

  const steps = opts.toolSteps ?? []
  if (steps.length > 0) {
    const toolLines: string[] = []
    for (const step of steps.slice(-12)) {
      const name = redact(step.toolName || step.callId).replace(/\s+/g, ' ').trim().slice(0, 48)
      if (!name) continue
      const target = summarizeStepTarget(step.input, redact, EXEC_TARGET_KEYS, 60)
      toolLines.push(`- ${target ? `${name}(${target})` : name} [${step.status === 'done' ? 'done' : 'cancelled/error'}]`)
    }
    if (toolLines.length > 0) {
      sections.push(`Tool calls before interruption:\n${truncateUtf8(toolLines.join('\n'), Math.max(64, Math.min(1024, Math.floor(innerBudget * 0.4))))}`)
    }
  }

  const rawPartial = opts.partialAssistantText?.trim() ?? ''
  if (rawPartial) {
    const cleanPartial = redact(rawPartial).replace(/\r\n/g, '\n').trim()
    if (cleanPartial) {
      const partialBudget = Math.min(1024, Math.max(128, innerBudget - utf8Len(sections.join('\n\n')) - 64))
      sections.push(`Partial assistant output before interruption:\n${truncateUtf8Tail(cleanPartial, partialBudget)}`)
    }
  }

  if (sections.length === 0) return undefined
  const body = truncateUtf8(sections.join('\n\n'), innerBudget)
  return body.trim() !== '' ? `${openTag}${body}${closeTag}` : undefined
}

export function buildAcpPromptBlocksFromUsers(
  users: readonly UserMessage[],
  opts: {
    supportsImages: boolean
    sessionContextPrefix?: string
    handoffPrefix?: string
    interruptionNotice?: string
    steeredTurnContext?: string
    turnConstraint?: string
    redact?: (text: string) => string
  },
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const prefixParts = [
    opts.sessionContextPrefix,
    opts.handoffPrefix,
    opts.interruptionNotice,
    opts.steeredTurnContext ? (opts.redact ? opts.redact(opts.steeredTurnContext) : opts.steeredTurnContext) : undefined,
    opts.turnConstraint,
  ].filter((p): p is string => Boolean(p))
  if (prefixParts.length > 0) blocks.push({ type: 'text', text: prefixParts.join('\n\n') })

  if (users.length === 0) {
    blocks.push({ type: 'text', text: 'Please continue based on the conversation history above.' })
    return blocks
  }

  for (const user of users) {
    if (typeof user.content === 'string') {
      if (user.content.length > 0) blocks.push({ type: 'text', text: user.content })
      continue
    }
    for (const part of user.content) {
      if (part.type === 'text' && part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text })
      } else if (part.type === 'image') {
        blocks.push(
          opts.supportsImages
            ? { type: 'image', data: part.data, mimeType: part.mimeType }
            : { type: 'text', text: `[Image attachment (${part.mimeType}) omitted because this ACP agent does not advertise image input capability.]` },
        )
      }
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
}

export type AcpTurnRouteDecision =
  | { readonly kind: 'incremental_warm'; readonly tailUsers: UserMessage[] }
  | { readonly kind: 'incremental_cold_resume'; readonly tailUsers: UserMessage[] }
  | { readonly kind: 'unresumable_rebuild'; readonly prior: NonSystemMessage[]; readonly currentUsers: UserMessage[] }
  | {
      readonly kind: 'crash_recovery'
      readonly canAttemptColdResume: boolean
      readonly prefixMatched: boolean
      readonly tailUsers: UserMessage[]
      readonly prior: NonSystemMessage[]
      readonly currentUsers: UserMessage[]
    }
  | {
      readonly kind: 'fresh_new'
      readonly prior: NonSystemMessage[]
      readonly currentUsers: UserMessage[]
      readonly reason?: 'mcp_allow_changed'
    }

export interface AcpTurnRouteInput {
  readonly binding: AcpConversationBinding | null
  readonly hasWarmSlot: boolean
  readonly agentId: string
  readonly nodeId: string
  readonly cwd: string
  readonly mcpAllowKey: string
  readonly sessionContextHash: string | undefined
  readonly nonSystem: readonly NonSystemMessage[]
}

/** Pure 4-case routing decision table (incremental, mismatch/fresh, unresumable rebuild, crash recovery). */
export function decideAcpTurnRoute(input: AcpTurnRouteInput): AcpTurnRouteDecision {
  const { binding, hasWarmSlot, agentId, nodeId, cwd, mcpAllowKey, nonSystem } = input
  const { prior, currentUsers } = splitTrailingUserMessages(nonSystem)
  if (binding === null) return { kind: 'fresh_new', prior, currentUsers }

  const targetMatches = binding.agentId === agentId && binding.nodeId === nodeId && binding.cwd === cwd
  const mcpMatches = binding.mcpAllowKey === mcpAllowKey
  const identityMatches = targetMatches && mcpMatches && binding.sessionContextHash === input.sessionContextHash
  const tail = nonSystem.slice(binding.syncedNonSystemCount)
  const prefixMatches =
    nonSystem.length > binding.syncedNonSystemCount &&
    tail.length > 0 &&
    tail.every((m) => m.role === 'user') &&
    computeNonSystemPrefixHash(nonSystem, binding.syncedNonSystemCount) === binding.syncedNonSystemHash

  if (binding.inFlight) {
    return {
      kind: 'crash_recovery',
      canAttemptColdResume: identityMatches && (binding.resumable || binding.loadable),
      prefixMatched: prefixMatches,
      tailUsers: prefixMatches ? (tail as UserMessage[]) : currentUsers,
      prior,
      currentUsers,
    }
  }
  if (!identityMatches || !prefixMatches) {
    const reason = targetMatches && prefixMatches && !mcpMatches ? 'mcp_allow_changed' : undefined
    return { kind: 'fresh_new', prior, currentUsers, ...(reason !== undefined ? { reason } : {}) }
  }
  const tailUsers = tail as UserMessage[]
  if (hasWarmSlot) return { kind: 'incremental_warm', tailUsers }
  if (binding.resumable || binding.loadable) return { kind: 'incremental_cold_resume', tailUsers }
  return { kind: 'unresumable_rebuild', prior, currentUsers }
}

/** Build a concise <= 2 KiB read-only workspace change summary from unsynced archived `acp_turns`. */
export function buildAcpWorkspaceHandoffSummary(
  unsyncedTurns: readonly AcpTurnTrace[],
  redact: (text: string) => string,
  budgetBytes: number = ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES,
): string | undefined {
  const relevant = unsyncedTurns.filter((t) => t.toolSteps.length > 0 || t.lastError !== undefined)
  if (relevant.length === 0) return undefined

  const openTag = '<acp_workspace_summary readonly="true">\nRecent external ACP agent tool activity in this conversation (read-only context):\n'
  const closeTag = '\n</acp_workspace_summary>'
  const innerBudget = Math.max(0, budgetBytes - utf8Len(openTag + closeTag))
  if (innerBudget <= 0) return undefined

  const lines: string[] = []
  for (const turn of relevant.slice(-6)) {
    lines.push(`- [${redact(turn.agentName)} (${turn.model}) @ ${turn.nodeId}:${redact(turn.cwd)} · ${turn.status}]`)
    for (const step of turn.toolSteps.slice(-12)) {
      const label = redact(step.toolName || step.callId).replace(/\s+/g, ' ').slice(0, 120)
      const inHint = summarizeStepTarget(step.input, redact, SUMMARY_TARGET_KEYS, 80, true)
      const outHint = step.resultText ? ` output=${redact(step.resultText).replace(/\s+/g, ' ').slice(0, 80)}` : ''
      lines.push(`  • ${label} (${step.status})${inHint ? ` input=${inHint}` : ''}${outHint}`)
    }
    if (turn.lastError) lines.push(`  • error: ${redact(turn.lastError).replace(/\s+/g, ' ').slice(0, 160)}`)
  }

  const body = truncateUtf8(lines.join('\n'), innerBudget)
  return body.trim() !== '' ? `${openTag}${body}${closeTag}` : undefined
}
