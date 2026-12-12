/**
 * Pure non-system cursor hashing, 4-way ACP session routing, 32 KiB history handoff formatting,
 * and <= 2 KiB LLM-switchback workspace summary builder for `builtin:acp`.
 */
import { createHash } from 'node:crypto'
import type { AssistantMessage, ImageContent, Message, TextContent, ThinkingContent, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import type { ExternalTurnToolStep } from '@helmx/protocol'
import type { AcpConversationBinding, AcpTurnTrace } from './session-doc-types.js'

export const ACP_HANDOFF_BUDGET_BYTES = 32 * 1024
export const ACP_SESSION_CONTEXT_BUDGET_BYTES = 10 * 1024
export const ACP_HANDOFF_TOOL_RESULT_MAX_BYTES = 1536
export const ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES = 300
export const ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES = 2 * 1024
export const ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES = 3 * 1024
const ACP_READ_ONLY_CONSTRAINT_MAX_BYTES = 4 * 1024

const GENERIC_READ_ONLY_CONSTRAINT = [
  '<read_only_mode>',
  'This conversation is currently in READ-ONLY mode. Inspect and analyze only: do NOT edit, write, or delete workspace files, run mutating shell commands, create git commits, or mutate external state until read-only mode is lifted.',
  '</read_only_mode>',
].join('\n')

export type NonSystemMessage = Exclude<Message, { role: 'system' }>

export function extractNonSystemMessages(messages: readonly Message[]): NonSystemMessage[] {
  const out: NonSystemMessage[] = []
  for (const msg of messages) {
    if (msg.role !== 'system') out.push(msg)
  }
  return out
}

/**
 * Extract currently active leading/patched system sections (`role === 'system'`) from transcript messages.
 */
export function extractSystemSections(messages: readonly Message[]): Map<string, string> {
  const sections = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role !== 'system') continue
    const raw = (msg as { sections?: unknown }).sections
    if (raw === null || raw === undefined || typeof raw !== 'object') continue
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (
          item !== null &&
          typeof item === 'object' &&
          typeof (item as { id?: unknown }).id === 'string' &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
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

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function canonicalizeContentBlock(block: TextContent | ThinkingContent | ImageContent | ToolCall): unknown {
  if (block.type === 'text') {
    return { type: 'text', text: block.text }
  }
  if (block.type === 'thinking') {
    return { type: 'thinking', thinking: block.thinking }
  }
  if (block.type === 'image') {
    return { type: 'image', mimeType: block.mimeType, dataSha256: sha256Hex(block.data) }
  }
  if (block.type === 'toolCall') {
    return {
      type: 'toolCall',
      id: block.id,
      name: block.name,
      arguments: block.arguments,
    }
  }
  return { type: 'unknown' }
}

function canonicalizeMessage(msg: NonSystemMessage): unknown {
  if (msg.role === 'user') {
    const content = typeof msg.content === 'string'
      ? [{ type: 'text', text: msg.content }]
      : msg.content.map((b) => canonicalizeContentBlock(b))
    return { role: 'user', content }
  }
  if (msg.role === 'assistant') {
    const asst = msg as AssistantMessage
    return {
      role: 'assistant',
      stopReason: asst.stopReason,
      content: asst.content.map((b) => canonicalizeContentBlock(b)),
    }
  }
  const tr = msg as ToolResultMessage
  return {
    role: 'toolResult',
    toolCallId: tr.toolCallId,
    toolName: tr.toolName,
    isError: tr.isError,
    content: tr.content.map((b) => canonicalizeContentBlock(b)),
  }
}

/**
 * Compute deterministic SHA-256 hex digest over the first `count` non-system messages.
 * Excludes all `role === 'system'` entries and volatile metadata (`durationMs`, `usage`, `thinkingLevel`).
 */
export function computeNonSystemPrefixHash(
  nonSystem: readonly NonSystemMessage[],
  count: number = nonSystem.length,
): string {
  const h = createHash('sha256')
  const limit = Math.max(0, Math.min(count, nonSystem.length))
  h.update(`v1:${limit}\n`, 'utf8')
  for (let i = 0; i < limit; i += 1) {
    h.update(JSON.stringify(canonicalizeMessage(nonSystem[i]!)), 'utf8')
    h.update('\n', 'utf8')
  }
  return h.digest('hex')
}

export function splitTrailingUserMessages(nonSystem: readonly NonSystemMessage[]): {
  prior: NonSystemMessage[]
  currentUsers: UserMessage[]
} {
  let splitIdx = nonSystem.length
  while (splitIdx > 0 && nonSystem[splitIdx - 1]!.role === 'user') {
    splitIdx -= 1
  }
  return {
    prior: nonSystem.slice(0, splitIdx),
    currentUsers: nonSystem.slice(splitIdx) as UserMessage[],
  }
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  // Avoid splitting a UTF-16 surrogate pair.
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1)
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1
  }
  return text.slice(0, lo)
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) hi = mid
    else lo = mid + 1
  }
  // Avoid starting on a trailing UTF-16 low surrogate.
  if (hi < text.length) {
    const code = text.charCodeAt(hi)
    if (code >= 0xdc00 && code <= 0xdfff) hi += 1
  }
  return text.slice(hi)
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '...[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) return sliceUtf8Prefix(text, maxBytes)
  const target = maxBytes - suffixBytes
  return `${sliceUtf8Prefix(text, target)}${suffix}`
}

function truncateUtf8HeadTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const marker = '\n...[omitted middle of tool output]...\n'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  if (maxBytes <= markerBytes + 16) {
    return truncateUtf8(text, maxBytes)
  }
  const available = maxBytes - markerBytes
  const headBytes = Math.ceil(available * 0.6)
  const tailBytes = available - headBytes
  return `${sliceUtf8Prefix(text, headBytes)}${marker}${sliceUtf8Suffix(text, tailBytes)}`
}

function extractPureMemoryContent(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const startIdx = trimmed.indexOf('<memory>')
  const endIdx = trimmed.lastIndexOf('</memory>')
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const slice = trimmed.slice(startIdx, endIdx + '</memory>'.length).trim()
    return slice !== '' ? slice : undefined
  }
  return `<memory>\n${trimmed}\n</memory>`
}

function extractPureMemoryTopics(raw: string): string | undefined {
  const bullets = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
  if (bullets.length === 0) return undefined
  return `<memory_topics>\n${bullets.join('\n')}\n</memory_topics>`
}

const EXCLUDED_SESSION_CONTEXT_SECTION_IDS = new Set([
  'profile.system',
  'memory',
  'memory.content',
  'memory.topics',
  'memory.guide',
  'prompt.actions',
  'profile.skills',
  'acp.workspace_handoff',
  'plan',
])

function isExcludedSessionContextSectionId(id: string): boolean {
  return (
    EXCLUDED_SESSION_CONTEXT_SECTION_IDS.has(id) ||
    id.startsWith('prompt.tools') ||
    id.startsWith('plan.')
  )
}

function extractActiveSwarmGroupContent(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const startIdx = trimmed.indexOf('<active_swarm_group')
  if (startIdx === -1) return undefined
  const endTag = '</active_swarm_group>'
  const endIdx = trimmed.lastIndexOf(endTag)
  if (endIdx !== -1 && endIdx > startIdx) {
    const slice = trimmed.slice(startIdx, endIdx + endTag.length).trim()
    return slice !== '' ? slice : undefined
  }
  const rest = trimmed.slice(startIdx).trim()
  return rest !== '' ? rest : undefined
}

export interface BuildAcpSessionContextOptions {
  readonly profileSystemPrompt?: string
  readonly systemSections?: ReadonlyMap<string, string>
  readonly redact?: (text: string) => string
  readonly budgetBytes?: number
}

/**
 * Build a strictly whitelisted, `<= 10 KiB` `<helmx_session_context>` prefix injected ONLY on a
 * fresh `session/new` open (never on warm incremental turns or cold resume).
 *
 * Whitelisted sources:
 * - Profile system prompt (`profileSystemPrompt` or `sections['profile.system']`);
 * - Pure long-term memory knowledge (`sections['memory.content']` / `sections['memory']`,
 *   stripping host LLM tool instructions, plus pure topic bullets from `sections['memory.topics']`);
 * - Active Swarm group collaboration rules (any non-excluded section containing `<active_swarm_group`).
 *
 * Strictly excludes `prompt.tools.*`, `prompt.actions` / `<available_actions>`, `profile.skills` /
 * `load_skill`, `ask_user`, `memory.guide`, `acp.workspace_handoff`, and any other host LLM tool instructions.
 */
export function buildAcpSessionContextPrefix(
  opts: BuildAcpSessionContextOptions,
): string | undefined {
  const redact = opts.redact ?? ((s: string) => s)
  const budgetBytes = opts.budgetBytes ?? ACP_SESSION_CONTEXT_BUDGET_BYTES
  const openTag = '<helmx_session_context>\n'
  const closeTag = '\n</helmx_session_context>'
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, 'utf8')
  const innerBudget = Math.max(0, budgetBytes - wrapperBytes)
  if (innerBudget <= 0) return undefined

  const rawProfilePrompt =
    opts.profileSystemPrompt !== undefined && opts.profileSystemPrompt.trim() !== ''
      ? opts.profileSystemPrompt.trim()
      : opts.systemSections?.get('profile.system')?.trim()

  const parts: string[] = []
  if (rawProfilePrompt) {
    const cleanProfile = redact(rawProfilePrompt).trim()
    if (cleanProfile !== '') {
      parts.push(`<profile_instructions>\n${cleanProfile}\n</profile_instructions>`)
    }
  }

  const sections = opts.systemSections
  if (sections !== undefined) {
    const rawMemory = sections.get('memory.content') ?? sections.get('memory')
    if (rawMemory !== undefined) {
      const pureMemory = extractPureMemoryContent(redact(rawMemory))
      if (pureMemory !== undefined) {
        parts.push(pureMemory)
      }
    }
    const rawTopics = sections.get('memory.topics')
    if (rawTopics !== undefined) {
      const pureTopics = extractPureMemoryTopics(redact(rawTopics))
      if (pureTopics !== undefined) {
        parts.push(pureTopics)
      }
    }
    for (const [id, text] of sections) {
      if (isExcludedSessionContextSectionId(id)) continue
      if (!text.includes('<active_swarm_group')) continue
      const swarmRules = extractActiveSwarmGroupContent(redact(text))
      if (swarmRules !== undefined) {
        parts.push(swarmRules)
      }
    }
  }

  if (parts.length === 0) return undefined

  const sep = '\n\n'
  const joinedAll = parts.join(sep)
  if (Buffer.byteLength(joinedAll, 'utf8') <= innerBudget) {
    return `${openTag}${joinedAll}${closeTag}`
  }

  // Fit parts fairly within innerBudget so a huge profile prompt never crowds out memory completely.
  const sepBytes = Buffer.byteLength(sep, 'utf8')
  const usable = Math.max(0, innerBudget - sepBytes * (parts.length - 1))
  const byteLengths = parts.map((p) => Buffer.byteLength(p, 'utf8'))
  const fitted: string[] = new Array(parts.length).fill('')
  let remainingBudget = usable
  let remainingCount = parts.length
  const done = new Array(parts.length).fill(false)

  // First grant full budget to parts that fit within an equal share.
  let progressed = true
  while (progressed && remainingCount > 0) {
    progressed = false
    const share = Math.floor(remainingBudget / remainingCount)
    for (let i = 0; i < parts.length; i += 1) {
      if (!done[i] && byteLengths[i]! <= share) {
        fitted[i] = parts[i]!
        remainingBudget -= byteLengths[i]!
        remainingCount -= 1
        done[i] = true
        progressed = true
      }
    }
  }
  if (remainingCount > 0) {
    const share = Math.floor(remainingBudget / remainingCount)
    for (let i = 0; i < parts.length; i += 1) {
      if (!done[i]) {
        fitted[i] = truncateUtf8(parts[i]!, share)
      }
    }
  }

  const finalInner = truncateUtf8(fitted.filter((s) => s !== '').join(sep), innerBudget)
  if (finalInner.trim() === '') return undefined
  return `${openTag}${finalInner}${closeTag}`
}

/**
 * Build a concise read-only constraint prepended to the current turn's prompt blocks when a
 * `CONVERSATION_ACTION_GUARD_CAPABILITY_ID` provider marks the conversation read-only.
 */
export function buildReadOnlyTurnConstraint(
  systemSections: ReadonlyMap<string, string> | undefined,
  redact: (text: string) => string = (s) => s,
): string {
  if (systemSections !== undefined) {
    let sectionText = systemSections.get('plan.mode')
    if (sectionText === undefined || sectionText.trim() === '') {
      for (const [id, text] of systemSections) {
        if ((id === 'plan' || id.startsWith('plan.')) && text.trim() !== '') {
          sectionText = text
          break
        }
      }
    }
    if (sectionText !== undefined && sectionText.trim() !== '') {
      return truncateUtf8(redact(sectionText.trim()), ACP_READ_ONLY_CONSTRAINT_MAX_BYTES)
    }
  }
  return GENERIC_READ_ONLY_CONSTRAINT
}

function summarizeExecutedStepTarget(input: unknown, redact: (text: string) => string): string {
  if (input === undefined || input === null) return ''
  let raw = ''
  if (typeof input === 'string') {
    raw = input
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>
    for (const key of ['command', 'path', 'file', 'pattern', 'query', 'actionId', 'title']) {
      if (typeof obj[key] === 'string' && (obj[key] as string).trim() !== '') {
        raw = obj[key] as string
        break
      }
    }
  }
  if (raw === '') return ''
  const clean = redact(raw).replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean
}

function formatExecutedStepsLine(
  trace: AcpTurnTrace,
  redact: (text: string) => string,
  maxBytes: number = ACP_HANDOFF_EXECUTED_SUMMARY_MAX_BYTES,
): string | undefined {
  if (trace.toolSteps.length === 0) return undefined
  const entries: string[] = []
  for (const step of trace.toolSteps) {
    const name = redact(step.toolName || step.callId).replace(/\s+/g, ' ').trim().slice(0, 40)
    if (name === '') continue
    const target = summarizeExecutedStepTarget(step.input, redact)
    entries.push(target !== '' ? `${name}(${target})` : name)
  }
  if (entries.length === 0) return undefined

  const prefix = '[Executed: '
  const suffix = ']'
  const full = `${prefix}${entries.join(', ')}${suffix}`
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) {
    return full
  }

  const chosen: string[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const remaining = entries.length - (i + 1)
    const overflowTag = remaining > 0 ? `, +${remaining} more` : ''
    const candidate = `${prefix}${[...chosen, entries[i]!].join(', ')}${overflowTag}${suffix}`
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      chosen.push(entries[i]!)
    } else {
      break
    }
  }
  if (chosen.length === 0) {
    const innerBudget = Math.max(0, maxBytes - Buffer.byteLength(prefix + suffix, 'utf8'))
    const firstTrimmed = truncateUtf8(entries[0]!, innerBudget)
    return `${prefix}${firstTrimmed}${suffix}`
  }
  const omitted = entries.length - chosen.length
  const tail = omitted > 0 ? `, +${omitted} more` : ''
  return `${prefix}${chosen.join(', ')}${tail}${suffix}`
}

function formatMessageForHandoff(
  msg: NonSystemMessage,
  opts?: {
    matchedTrace?: AcpTurnTrace
    redact?: (text: string) => string
  },
): string {
  const redact = opts?.redact ?? ((s: string) => s)
  if (msg.role === 'user') {
    if (typeof msg.content === 'string') {
      return `[User]\n${msg.content}`
    }
    const parts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'text') parts.push(block.text)
      else if (block.type === 'image') parts.push(`[image attachment: ${block.mimeType}]`)
    }
    return `[User]\n${parts.join('\n')}`
  }
  if (msg.role === 'assistant') {
    const parts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim() !== '') {
        parts.push(block.text)
      } else if (block.type === 'toolCall') {
        parts.push(`[called tool: ${block.name}]`)
      }
    }
    const body = parts.length > 0 ? parts.join('\n') : `(assistant ${msg.stopReason})`
    const executedLine =
      opts?.matchedTrace !== undefined ? formatExecutedStepsLine(opts.matchedTrace, redact) : undefined
    return executedLine !== undefined ? `[Assistant]\n${body}\n${executedLine}` : `[Assistant]\n${body}`
  }
  const parts: string[] = []
  for (const block of msg.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push(`[image output: ${block.mimeType}]`)
  }
  const status = msg.isError ? 'error' : 'ok'
  const header = `[ToolResult: ${msg.toolName} (${status})]\n`
  const headerBytes = Buffer.byteLength(header, 'utf8')
  const rawBody = parts.join('\n')
  if (headerBytes >= ACP_HANDOFF_TOOL_RESULT_MAX_BYTES) {
    return truncateUtf8(`${header}${rawBody}`, ACP_HANDOFF_TOOL_RESULT_MAX_BYTES)
  }
  const bodyBudget = ACP_HANDOFF_TOOL_RESULT_MAX_BYTES - headerBytes
  return `${header}${truncateUtf8HeadTail(rawBody, bodyBudget)}`
}

export interface BuildConversationHistoryHandoffOptions {
  readonly archivedTurns?: readonly AcpTurnTrace[]
  readonly redact?: (text: string) => string
}

/**
 * Format prior non-system messages into a `<conversation_history_handoff>` block strictly bounded
 * by `budgetBytes` (default 32 KiB). When over budget, preserves head and tail messages and
 * explicitly marks how many intermediate messages were omitted.
 */
export function buildConversationHistoryHandoff(
  priorNonSystem: readonly NonSystemMessage[],
  budgetBytes: number = ACP_HANDOFF_BUDGET_BYTES,
  options?: BuildConversationHistoryHandoffOptions,
): string | undefined {
  if (priorNonSystem.length === 0) return undefined
  const openTag = '<conversation_history_handoff>\n'
  const closeTag = '\n</conversation_history_handoff>'
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, 'utf8')
  const innerBudget = Math.max(0, budgetBytes - wrapperBytes)
  if (innerBudget <= 0) return undefined

  const byTurnId = new Map<string, AcpTurnTrace>()
  const byTimestamp = new Map<number, AcpTurnTrace>()
  if (options?.archivedTurns) {
    for (const trace of options.archivedTurns) {
      byTurnId.set(trace.turnId, trace)
      byTimestamp.set(trace.assistantTimestamp, trace)
    }
  }

  const formatted = priorNonSystem.map((m) => {
    let matchedTrace: AcpTurnTrace | undefined
    if (m.role === 'assistant' && (byTurnId.size > 0 || byTimestamp.size > 0)) {
      const asst = m as AssistantMessage
      if (typeof asst.responseId === 'string' && asst.responseId !== '') {
        matchedTrace = byTurnId.get(asst.responseId)
      }
      if (matchedTrace === undefined && typeof asst.timestamp === 'number') {
        matchedTrace = byTimestamp.get(asst.timestamp)
      }
    }
    return formatMessageForHandoff(m, {
      ...(matchedTrace !== undefined ? { matchedTrace } : {}),
      ...(options?.redact !== undefined ? { redact: options.redact } : {}),
    })
  })
  const joinedAll = formatted.join('\n\n')
  if (Buffer.byteLength(joinedAll, 'utf8') <= innerBudget) {
    return `${openTag}${joinedAll}${closeTag}`
  }

  // Over budget: keep head + tail within innerBudget and explicitly report omitted count.
  const sep = '\n\n'
  const sepBytes = Buffer.byteLength(sep, 'utf8')
  const omissionMarker = (omitted: number): string =>
    `... [${omitted} intermediate message${omitted === 1 ? '' : 's'} omitted to fit 32 KiB handoff budget] ...`
  const maxMarkerBytes = Buffer.byteLength(omissionMarker(priorNonSystem.length), 'utf8')
  const availableForItems = Math.max(0, innerBudget - maxMarkerBytes - sepBytes * 2)

  if (formatted.length === 1) {
    return `${openTag}${truncateUtf8(formatted[0]!, innerBudget)}${closeTag}`
  }

  const headTarget = Math.floor(availableForItems * 0.35)
  const headItems: string[] = []
  let headBytes = 0
  let headIdx = 0
  while (headIdx < formatted.length - 1) {
    const item = formatted[headIdx]!
    const itemBytes = Buffer.byteLength(item, 'utf8') + (headItems.length > 0 ? sepBytes : 0)
    if (headBytes + itemBytes > headTarget) {
      if (headItems.length === 0 && headTarget > 64) {
        headItems.push(truncateUtf8(item, headTarget))
        headBytes = Buffer.byteLength(headItems[0]!, 'utf8')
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
    const itemBytes = Buffer.byteLength(item, 'utf8') + (tailItems.length > 0 ? sepBytes : 0)
    if (tailBytes + itemBytes > tailBudget) {
      if (tailItems.length === 0 && tailBudget > 64) {
        tailItems.unshift(truncateUtf8(item, tailBudget))
        tailBytes = Buffer.byteLength(tailItems[0]!, 'utf8')
        tailIdx -= 1
      }
      break
    }
    tailItems.unshift(item)
    tailBytes += itemBytes
    tailIdx -= 1
  }

  const omitted = Math.max(0, tailIdx - headIdx + 1)
  const parts: string[] = []
  if (headItems.length > 0) parts.push(headItems.join(sep))
  if (omitted > 0) parts.push(omissionMarker(omitted))
  if (tailItems.length > 0) parts.push(tailItems.join(sep))
  const finalInner = truncateUtf8(parts.join(sep), innerBudget)
  return `${openTag}${finalInner}${closeTag}`
}

export interface BuildSteeredTurnContextOptions {
  /** User messages from the interrupted segment (original request or prior steer). */
  readonly interruptedUsers: readonly UserMessage[]
  /** Partial assistant output emitted during the interrupted segment (tail kept when over budget). */
  readonly partialAssistantText?: string
  /** Tool steps recorded during the interrupted segment (completed / error / cancelled). */
  readonly toolSteps?: readonly ExternalTurnToolStep[]
  readonly redact?: (text: string) => string
  readonly budgetBytes?: number
}

function extractUserPreviewText(users: readonly UserMessage[]): string {
  const parts: string[] = []
  for (const user of users) {
    if (typeof user.content === 'string') {
      const trimmed = user.content.trim()
      if (trimmed !== '') parts.push(trimmed)
      continue
    }
    for (const block of user.content) {
      if (block.type === 'text') {
        const trimmed = block.text.trim()
        if (trimmed !== '') parts.push(trimmed)
      } else if (block.type === 'image') {
        parts.push(`[image attachment: ${block.mimeType}]`)
      }
    }
  }
  return parts.join('\n').trim()
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const prefix = '...[earlier output omitted]...\n'
  const prefixBytes = Buffer.byteLength(prefix, 'utf8')
  if (maxBytes <= prefixBytes) return sliceUtf8Suffix(text, maxBytes)
  return `${prefix}${sliceUtf8Suffix(text, maxBytes - prefixBytes)}`
}

/**
 * Build a strictly bounded (`<= 3 KiB`) `<steered_turn_context>` block summarizing the interrupted
 * segment so warm continuation works cleanly across BOTH ACP CLI behaviors (CLIs that preserve
 * partial turn history AND CLIs that roll back a cancelled turn).
 */
export function buildSteeredTurnContextPrefix(
  opts: BuildSteeredTurnContextOptions,
): string | undefined {
  const redact = opts.redact ?? ((s: string) => s)
  const budgetBytes = opts.budgetBytes ?? ACP_STEERED_TURN_CONTEXT_BUDGET_BYTES
  const openTag =
    '<steered_turn_context>\nThe previous in-flight response was interrupted by a new user steering instruction below. Summary of the interrupted segment:\n'
  const closeTag = '\n</steered_turn_context>'
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, 'utf8')
  const innerBudget = Math.max(0, budgetBytes - wrapperBytes)
  if (innerBudget <= 0) return undefined

  const sections: string[] = []

  const rawUserPreview = extractUserPreviewText(opts.interruptedUsers)
  if (rawUserPreview !== '') {
    const cleanReq = redact(rawUserPreview).replace(/\r\n/g, '\n').trim()
    if (cleanReq !== '') {
      const reqBudget = Math.min(768, Math.floor(innerBudget * 0.35))
      sections.push(`Original request:\n${truncateUtf8(cleanReq, Math.max(64, reqBudget))}`)
    }
  }

  const steps = opts.toolSteps ?? []
  if (steps.length > 0) {
    const toolLines: string[] = []
    for (const step of steps.slice(-12)) {
      const name = redact(step.toolName || step.callId).replace(/\s+/g, ' ').trim().slice(0, 48)
      if (name === '') continue
      const target = summarizeExecutedStepTarget(step.input, redact)
      const label = target !== '' ? `${name}(${target})` : name
      const statusLabel = step.status === 'done' ? 'done' : 'cancelled/error'
      toolLines.push(`- ${label} [${statusLabel}]`)
    }
    if (toolLines.length > 0) {
      const toolsBudget = Math.min(1024, Math.floor(innerBudget * 0.4))
      const toolBody = truncateUtf8(toolLines.join('\n'), Math.max(64, toolsBudget))
      sections.push(`Tool calls before interruption:\n${toolBody}`)
    }
  }

  const rawPartial = opts.partialAssistantText?.trim() ?? ''
  if (rawPartial !== '') {
    const cleanPartial = redact(rawPartial).replace(/\r\n/g, '\n').trim()
    if (cleanPartial !== '') {
      const usedBytes = Buffer.byteLength(sections.join('\n\n'), 'utf8')
      const remaining = Math.max(128, innerBudget - usedBytes - 64)
      const partialBudget = Math.min(1024, remaining)
      sections.push(`Partial assistant output before interruption:\n${truncateUtf8Tail(cleanPartial, partialBudget)}`)
    }
  }

  if (sections.length === 0) return undefined

  const body = truncateUtf8(sections.join('\n\n'), innerBudget)
  if (body.trim() === '') return undefined
  return `${openTag}${body}${closeTag}`
}

export function buildAcpPromptBlocksFromUsers(
  users: readonly UserMessage[],
  opts: {
    supportsImages: boolean
    sessionContextPrefix?: string
    handoffPrefix?: string
    interruptionNotice?: string
    steeredTurnContext?: string
    readOnlyConstraint?: string
    redact?: (text: string) => string
  },
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const prefixParts: string[] = []
  if (opts.sessionContextPrefix) prefixParts.push(opts.sessionContextPrefix)
  if (opts.handoffPrefix) prefixParts.push(opts.handoffPrefix)
  if (opts.interruptionNotice) prefixParts.push(opts.interruptionNotice)
  if (opts.steeredTurnContext) {
    prefixParts.push(opts.redact ? opts.redact(opts.steeredTurnContext) : opts.steeredTurnContext)
  }
  if (opts.readOnlyConstraint) prefixParts.push(opts.readOnlyConstraint)
  if (prefixParts.length > 0) {
    blocks.push({ type: 'text', text: prefixParts.join('\n\n') })
  }

  if (users.length === 0) {
    blocks.push({
      type: 'text',
      text: 'Please continue based on the conversation history above.',
    })
    return blocks
  }

  for (const user of users) {
    if (typeof user.content === 'string') {
      if (user.content.length > 0) {
        blocks.push({ type: 'text', text: user.content })
      }
      continue
    }
    for (const part of user.content) {
      if (part.type === 'text') {
        if (part.text.length > 0) {
          blocks.push({ type: 'text', text: part.text })
        }
      } else if (part.type === 'image') {
        if (opts.supportsImages) {
          blocks.push({
            type: 'image',
            data: part.data,
            mimeType: part.mimeType,
          })
        } else {
          blocks.push({
            type: 'text',
            text: `[Image attachment (${part.mimeType}) omitted because this ACP agent does not advertise image input capability.]`,
          })
        }
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' })
  }
  return blocks
}

export type AcpTurnRouteDecision =
  | {
      readonly kind: 'incremental_warm'
      readonly tailUsers: UserMessage[]
    }
  | {
      readonly kind: 'incremental_cold_resume'
      readonly tailUsers: UserMessage[]
    }
  | {
      readonly kind: 'unresumable_rebuild'
      readonly prior: NonSystemMessage[]
      readonly currentUsers: UserMessage[]
    }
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
  readonly nonSystem: readonly NonSystemMessage[]
}

/**
 * Pure 4-case routing decision table matching §二.3 of the design spec:
 * 1. Normal incremental (`incremental_warm` / `incremental_cold_resume`)
 * 2. Mismatch / fresh / target change / rewind / reset / compact (`fresh_new`)
 * 3. Unresumable evicted rebuild (`unresumable_rebuild`)
 * 4. In-flight crash recovery (`crash_recovery`)
 */
export function decideAcpTurnRoute(input: AcpTurnRouteInput): AcpTurnRouteDecision {
  const { binding, hasWarmSlot, agentId, nodeId, cwd, mcpAllowKey, nonSystem } = input
  const { prior, currentUsers } = splitTrailingUserMessages(nonSystem)

  if (binding === null) {
    return { kind: 'fresh_new', prior, currentUsers }
  }

  const targetMatches =
    binding.agentId === agentId &&
    binding.nodeId === nodeId &&
    binding.cwd === cwd
  const mcpMatches = binding.mcpAllowKey === mcpAllowKey
  const identityMatches = targetMatches && mcpMatches

  const tail = nonSystem.slice(binding.syncedNonSystemCount)
  const prefixMatches =
    nonSystem.length > binding.syncedNonSystemCount &&
    tail.length > 0 &&
    tail.every((m) => m.role === 'user') &&
    computeNonSystemPrefixHash(nonSystem, binding.syncedNonSystemCount) === binding.syncedNonSystemHash

  // Case 4: Previous turn crashed mid-flight (`inFlight: true`) -> never blindly incremental-send.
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

  // Case 2: Identity or prefix mismatch (model/target/MCP change, rewind, reset, compact, or LLM turn in between).
  if (!identityMatches || !prefixMatches) {
    const reason = targetMatches && prefixMatches && !mcpMatches ? 'mcp_allow_changed' : undefined
    return {
      kind: 'fresh_new',
      prior,
      currentUsers,
      ...(reason !== undefined ? { reason } : {}),
    }
  }

  const tailUsers = tail as UserMessage[]

  // Case 1a: Warm live slot available.
  if (hasWarmSlot) {
    return { kind: 'incremental_warm', tailUsers }
  }

  // Case 1b: Cold resume supported.
  if (binding.resumable || binding.loadable) {
    return { kind: 'incremental_cold_resume', tailUsers }
  }

  // Case 3: Prefix matched and not inFlight, but warm slot gone and agent cannot cold-resume/load.
  return { kind: 'unresumable_rebuild', prior, currentUsers }
}

function summarizeStepInput(input: unknown, redact: (text: string) => string): string {
  if (input === undefined || input === null) return ''
  let raw = ''
  if (typeof input === 'string') {
    raw = input
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>
    for (const key of ['command', 'path', 'title', 'pattern', 'query', 'actionId']) {
      if (typeof obj[key] === 'string' && obj[key] !== '') {
        raw = obj[key] as string
        break
      }
    }
    if (raw === '') {
      try {
        raw = JSON.stringify(obj)
      } catch {
        raw = ''
      }
    }
  } else {
    try {
      raw = JSON.stringify(input)
    } catch {
      raw = String(input)
    }
  }
  const clean = redact(raw).replace(/\s+/g, ' ').trim().slice(0, 80)
  return clean !== '' ? ` input=${clean}` : ''
}

/**
 * Build a concise <= 2 KiB read-only workspace change summary from unsynced archived `acp_turns`
 * when switching from an ACP model back to an ordinary LLM.
 */
export function buildAcpWorkspaceHandoffSummary(
  unsyncedTurns: readonly AcpTurnTrace[],
  redact: (text: string) => string,
  budgetBytes: number = ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES,
): string | undefined {
  const relevant = unsyncedTurns.filter((t) => t.toolSteps.length > 0 || t.lastError !== undefined)
  if (relevant.length === 0) return undefined

  const openTag = '<acp_workspace_summary readonly="true">\nRecent external ACP agent tool activity in this conversation (read-only context):\n'
  const closeTag = '\n</acp_workspace_summary>'
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, 'utf8')
  const innerBudget = Math.max(0, budgetBytes - wrapperBytes)
  if (innerBudget <= 0) return undefined

  const lines: string[] = []
  for (const turn of relevant.slice(-6)) {
    const header = `- [${redact(turn.agentName)} (${turn.model}) @ ${turn.nodeId}:${redact(turn.cwd)} · ${turn.status}]`
    lines.push(header)
    for (const step of turn.toolSteps.slice(-12)) {
      const label = redact(step.toolName || step.callId).replace(/\s+/g, ' ').slice(0, 120)
      const status = step.status
      const inHint = summarizeStepInput(step.input, redact)
      const outHint = step.resultText
        ? ` output=${redact(step.resultText).replace(/\s+/g, ' ').slice(0, 80)}`
        : ''
      lines.push(`  • ${label} (${status})${inHint}${outHint}`)
    }
    if (turn.lastError) {
      lines.push(`  • error: ${redact(turn.lastError).replace(/\s+/g, ' ').slice(0, 160)}`)
    }
  }

  const body = truncateUtf8(lines.join('\n'), innerBudget)
  if (body.trim() === '') return undefined
  return `${openTag}${body}${closeTag}`
}
