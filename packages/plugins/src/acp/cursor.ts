/**
 * Pure non-system cursor hashing, 4-way ACP session routing, 32 KiB history handoff formatting,
 * and <= 2 KiB LLM-switchback workspace summary builder for `builtin:acp`.
 */
import { createHash } from 'node:crypto'
import type { AssistantMessage, ImageContent, Message, TextContent, ThinkingContent, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import type { AcpConversationBinding, AcpTurnTrace } from './session-doc-types.js'

export const ACP_HANDOFF_BUDGET_BYTES = 32 * 1024
export const ACP_LLM_SWITCHBACK_SUMMARY_BUDGET_BYTES = 2 * 1024

export type NonSystemMessage = Exclude<Message, { role: 'system' }>

export function extractNonSystemMessages(messages: readonly Message[]): NonSystemMessage[] {
  const out: NonSystemMessage[] = []
  for (const msg of messages) {
    if (msg.role !== 'system') out.push(msg)
  }
  return out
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

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '...[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  if (maxBytes <= suffixBytes) return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
  const target = maxBytes - suffixBytes
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= target) lo = mid
    else hi = mid - 1
  }
  return `${text.slice(0, lo)}${suffix}`
}

function formatMessageForHandoff(msg: NonSystemMessage): string {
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
    return `[Assistant]\n${body}`
  }
  const parts: string[] = []
  for (const block of msg.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push(`[image output: ${block.mimeType}]`)
  }
  const status = msg.isError ? 'error' : 'ok'
  return `[ToolResult: ${msg.toolName} (${status})]\n${parts.join('\n')}`
}

/**
 * Format prior non-system messages into a `<conversation_history_handoff>` block strictly bounded
 * by `budgetBytes` (default 32 KiB). When over budget, preserves head and tail messages and
 * explicitly marks how many intermediate messages were omitted.
 */
export function buildConversationHistoryHandoff(
  priorNonSystem: readonly NonSystemMessage[],
  budgetBytes: number = ACP_HANDOFF_BUDGET_BYTES,
): string | undefined {
  if (priorNonSystem.length === 0) return undefined
  const openTag = '<conversation_history_handoff>\n'
  const closeTag = '\n</conversation_history_handoff>'
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, 'utf8')
  const innerBudget = Math.max(0, budgetBytes - wrapperBytes)
  if (innerBudget <= 0) return undefined

  const formatted = priorNonSystem.map((m) => formatMessageForHandoff(m))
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

export function buildAcpPromptBlocksFromUsers(
  users: readonly UserMessage[],
  opts: {
    supportsImages: boolean
    handoffPrefix?: string
    interruptionNotice?: string
  },
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const prefixParts: string[] = []
  if (opts.handoffPrefix) prefixParts.push(opts.handoffPrefix)
  if (opts.interruptionNotice) prefixParts.push(opts.interruptionNotice)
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

  const identityMatches =
    binding.agentId === agentId &&
    binding.nodeId === nodeId &&
    binding.cwd === cwd &&
    binding.mcpAllowKey === mcpAllowKey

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
    return { kind: 'fresh_new', prior, currentUsers }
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
