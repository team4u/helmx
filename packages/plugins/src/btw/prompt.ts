/**
 * Pure prompt-guard constants and timeline-entry extraction helpers for `builtin:btw`.
 */
import { escapeXml, isJsonObject, type ConversationEntry } from '@helmx/protocol'
import {
  BTW_MAX_ERROR_CHARS,
  BTW_MAX_JOIN_PAYLOAD_CHARS,
  BTW_MAX_TOOL_SUMMARY_CHARS,
  BTW_UPSTREAM_CONTEXT_MAX_TURNS,
  BTW_UPSTREAM_PLAN_MAX_CHARS,
  BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS,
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

/** Stateful UI & delegation tools disallowed inside managed `#btw` side conversations. */
export const BTW_DISALLOWED_SIDE_EFFECT_TOOLS: ReadonlySet<string> = new Set([
  'ask_user',
  'update_steps',
  'plan_save',
  'plan_propose',
  'subagent',
  'SubagentWorkflow',
  'swarm_create_group',
  'swarm_dispatch_worker',
])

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

function extractEntryAssistantText(entry: ConversationEntry, redact: (text: string) => string): string {
  if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) return ''
  const chunks: string[] = []
  for (const msg of entry.model) {
    if (!isJsonObject(msg) || msg['role'] !== 'assistant') continue
    const stopReason = msg['stopReason']
    if (stopReason === 'error' || stopReason === 'aborted') continue
    const content = msg['content']
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    for (const block of content) {
      if (!isJsonObject(block)) continue
      if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
        texts.push(block['text'])
      }
    }
    if (texts.length > 0) chunks.push(redact(texts.join('\n')))
  }
  return chunks.join('\n\n').trim()
}

/**
 * Extract the latest settled (non-error, non-aborted) assistant reply text from `#btw`'s own
 * post-baseline entries. Returns `''` when no settled assistant reply exists yet.
 */
export function extractLatestSettledAssistantReply(
  btwEntries: ReadonlyArray<ConversationEntry>,
  redact: (text: string) => string,
): string {
  for (let i = btwEntries.length - 1; i >= 0; i -= 1) {
    const entry = btwEntries[i]!
    if (entry.kind !== 'pi.assistant') continue
    const text = extractEntryAssistantText(entry, redact)
    if (text !== '') return text
  }
  return ''
}

export interface UpstreamPlanContext {
  mode: string
  draftTitle?: string
  draftMarkdown?: string
  approvedTitle?: string
  approvedArtifactId?: string
  approvedArtifactName?: string
}

/** Parse the response of `builtin:plan` `get` action into a bounded optional plan summary. */
export function parseUpstreamPlanView(raw: unknown): UpstreamPlanContext | undefined {
  if (!isJsonObject(raw)) return undefined
  const mode = typeof raw['mode'] === 'string' ? raw['mode'] : 'normal'
  const draftRaw = isJsonObject(raw['draft']) ? raw['draft'] : undefined
  const approvedRaw = isJsonObject(raw['approved']) ? raw['approved'] : undefined

  const draftTitle =
    draftRaw !== undefined && typeof draftRaw['title'] === 'string' && draftRaw['title'].trim() !== ''
      ? draftRaw['title'].trim()
      : undefined
  const draftMarkdown =
    draftRaw !== undefined && typeof draftRaw['markdown'] === 'string' && draftRaw['markdown'].trim() !== ''
      ? draftRaw['markdown'].trim()
      : undefined

  const approvedTitle =
    approvedRaw !== undefined && typeof approvedRaw['title'] === 'string' && approvedRaw['title'].trim() !== ''
      ? approvedRaw['title'].trim()
      : undefined
  const approvedArtifactId =
    approvedRaw !== undefined && typeof approvedRaw['artifactId'] === 'string' && approvedRaw['artifactId'].trim() !== ''
      ? approvedRaw['artifactId'].trim()
      : undefined
  const approvedArtifactName =
    approvedRaw !== undefined && typeof approvedRaw['artifactName'] === 'string' && approvedRaw['artifactName'].trim() !== ''
      ? approvedRaw['artifactName'].trim()
      : undefined

  if (draftMarkdown === undefined && approvedTitle === undefined && approvedArtifactId === undefined) {
    return undefined
  }

  return {
    mode,
    ...(draftTitle !== undefined ? { draftTitle } : {}),
    ...(draftMarkdown !== undefined ? { draftMarkdown } : {}),
    ...(approvedTitle !== undefined ? { approvedTitle } : {}),
    ...(approvedArtifactId !== undefined ? { approvedArtifactId } : {}),
    ...(approvedArtifactName !== undefined ? { approvedArtifactName } : {}),
  }
}

export interface CrossProfileBtwPromptInput {
  parentConversationId: number
  parentProfileId: string
  targetProfileId: string
  parentEntries: ReadonlyArray<ConversationEntry>
  plan?: UpstreamPlanContext
  question: string
  redact: (text: string) => string
  maxTurns?: number
  maxTranscriptChars?: number
  maxPlanChars?: number
}

/**
 * Build a pure-code (zero extra LLM call) anti-sycophancy `<upstream_context>` packet placed
 * inside the cross-profile user message so parent assistant replies are NEVER passed as `role: 'assistant'`.
 */
export function buildCrossProfileBtwPrompt(input: CrossProfileBtwPromptInput): string {
  const maxTurns = input.maxTurns ?? BTW_UPSTREAM_CONTEXT_MAX_TURNS
  const maxTranscriptChars = input.maxTranscriptChars ?? BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS
  const maxPlanChars = input.maxPlanChars ?? BTW_UPSTREAM_PLAN_MAX_CHARS
  const { redact } = input

  // Slice after latest reset entry (`pi.reset`) so cleared history does not leak into cross-profile context.
  let resetIdx = -1
  for (let i = input.parentEntries.length - 1; i >= 0; i -= 1) {
    if (input.parentEntries[i]?.kind === 'pi.reset') {
      resetIdx = i
      break
    }
  }
  const activeEntries = resetIdx >= 0 ? input.parentEntries.slice(resetIdx + 1) : input.parentEntries

  const neutralLines: string[] = []
  for (const entry of activeEntries) {
    if (entry.kind === 'helmx.input' && isJsonObject(entry.data)) {
      const rawText = typeof entry.data['text'] === 'string' ? entry.data['text'].trim() : ''
      if (rawText === '') continue
      const label = entry.data['origin'] === 'human' ? '[User]' : '[Input]'
      neutralLines.push(`${label}: ${redact(rawText)}`)
      continue
    }
    if (entry.kind === 'pi.assistant') {
      const assistantText = extractEntryAssistantText(entry, redact)
      if (assistantText === '') continue
      neutralLines.push(`[Parent @${input.parentProfileId}]: ${assistantText}`)
    }
  }

  const tail = neutralLines.slice(-Math.max(1, maxTurns))
  const boundedReverse: string[] = []
  let remaining = maxTranscriptChars
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = tail[i]!
    const cost = line.length + 2
    if (boundedReverse.length > 0 && cost > remaining) break
    const text = boundedReverse.length === 0 && line.length > maxTranscriptChars ? truncateText(line, maxTranscriptChars) : line
    boundedReverse.push(text)
    remaining -= text.length + 2
    if (remaining <= 0) break
  }
  const transcriptBody = boundedReverse.length > 0 ? boundedReverse.reverse().join('\n\n') : '(no prior turns)'

  const packetLines: string[] = [
    `<upstream_context parent_conversation_id="${input.parentConversationId}" parent_profile="${escapeXml(input.parentProfileId)}" target_profile="${escapeXml(input.targetProfileId)}">`,
    `You are providing an independent cross-profile second opinion for parent conversation #${input.parentConversationId} (profile @${input.parentProfileId}).`,
    'Evaluate the question and any upstream claims critically from your own perspective rather than deferring to the parent assistant.',
    `If you need more detail beyond this excerpt, inspect parent conversation #${input.parentConversationId} entries or artifacts using read-only tools.`,
  ]

  if (input.plan !== undefined) {
    if (input.plan.draftMarkdown !== undefined) {
      const titleAttr = input.plan.draftTitle !== undefined ? ` title="${escapeXml(redact(input.plan.draftTitle))}"` : ''
      const boundedPlan = truncateText(redact(input.plan.draftMarkdown), maxPlanChars)
      packetLines.push(`<active_plan mode="${escapeXml(input.plan.mode)}"${titleAttr}>`)
      packetLines.push(boundedPlan)
      packetLines.push('</active_plan>')
    }
    if (input.plan.approvedTitle !== undefined || input.plan.approvedArtifactId !== undefined) {
      const attrs = [
        ...(input.plan.approvedTitle !== undefined ? [`title="${escapeXml(redact(input.plan.approvedTitle))}"`] : []),
        ...(input.plan.approvedArtifactId !== undefined ? [`artifact_id="${escapeXml(input.plan.approvedArtifactId)}"`] : []),
        ...(input.plan.approvedArtifactName !== undefined ? [`artifact_name="${escapeXml(redact(input.plan.approvedArtifactName))}"`] : []),
      ]
      packetLines.push(`<approved_plan ${attrs.join(' ')} />`)
    }
  }

  packetLines.push('<transcript>')
  packetLines.push(transcriptBody)
  packetLines.push('</transcript>')
  packetLines.push('</upstream_context>')
  packetLines.push('')
  packetLines.push(input.question.trim())

  return packetLines.join('\n')
}

export interface FormatBtwJoinPayloadInput {
  fromProfileId: string
  btwConversationId: number
  question: string
  body: string
  note?: string
  selected?: ReadonlyArray<string>
  maxChars?: number
}

/**
 * Format a selective or full `#btw` peer-assist report as a clean `<peer_assist from="@<profileId>">` payload
 * delivered back to the parent conversation via `deliverAgentReport`.
 */
export function formatBtwJoinPayload(input: FormatBtwJoinPayloadInput): string {
  const maxChars = input.maxChars ?? BTW_MAX_JOIN_PAYLOAD_CHARS
  const header = `<peer_assist from="@${escapeXml(input.fromProfileId)}" btw_conversation_id="${input.btwConversationId}" question="${escapeXml(truncateText(input.question.replace(/\s+/g, ' ').trim(), 200))}">`
  const footer = '</peer_assist>'
  const parts: string[] = [header]

  if (input.note !== undefined && input.note.trim() !== '') {
    parts.push('<human_note>')
    parts.push(input.note.trim())
    parts.push('</human_note>')
  }

  if (input.selected !== undefined && input.selected.length > 0) {
    parts.push(`<selected_points count="${input.selected.length}">`)
    parts.push(input.selected.map((item) => `- ${item}`).join('\n'))
    parts.push('</selected_points>')
  } else {
    parts.push(input.body.trim())
  }

  parts.push(footer)
  const full = parts.join('\n')
  if (full.length <= maxChars) return full

  const overhead = header.length + footer.length + 32
  const innerBudget = Math.max(120, maxChars - overhead)
  const inner = parts.slice(1, -1).join('\n')
  return `${header}\n${truncateText(inner, innerBudget)}\n${footer}`
}

/** Single-line summary digest for `meta.summary` on `btw:join-report` timeline entries. */
export function summarizeBtwJoinPreview(input: {
  note?: string
  selected?: ReadonlyArray<string>
  body: string
}): string {
  const raw =
    input.note !== undefined && input.note.trim() !== ''
      ? input.note
      : input.selected !== undefined && input.selected.length > 0
        ? input.selected.join(' · ')
        : input.body
  return truncateText(raw.replace(/\s+/g, ' ').trim(), 180)
}
