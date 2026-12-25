/** Pure prompt-guard constants and timeline-entry extraction helpers for `builtin:btw`. */
import { escapeXml, HelmxError, isJsonObject, type ConversationEntry } from '@helmx/protocol'
import {
  BTW_MAX_ERROR_CHARS, BTW_MAX_JOIN_PAYLOAD_CHARS, BTW_MAX_TOOL_SUMMARY_CHARS,
  BTW_UPSTREAM_CONTEXT_MAX_TURNS, BTW_UPSTREAM_PLAN_MAX_CHARS, BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS,
  type BtwToolCallSummary, type BtwTurn, type BtwUsageSummary,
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
  'ask_user', 'update_steps', 'plan_save', 'plan_propose', 'subagent', 'SubagentWorkflow', 'swarm_create_group', 'swarm_dispatch_worker',
])

const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const
const truncateText = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const nonEmptyTrimmed = (obj: Record<string, unknown> | undefined, key: string): string | undefined => {
  const v = obj?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

export function sliceEntriesAfterBaseline(
  entries: ReadonlyArray<ConversationEntry>,
  baselineEntryId: number | undefined,
): { found: boolean; entries: ConversationEntry[] } {
  if (baselineEntryId === undefined) return { found: true, entries: [...entries] }
  const idx = entries.findIndex((entry) => entry.id === baselineEntryId)
  return idx === -1 ? { found: false, entries: [...entries] } : { found: true, entries: entries.slice(idx + 1) }
}

function summarizeToolResultContent(content: unknown, redact: (text: string) => string): string | undefined {
  let raw = ''
  if (typeof content === 'string') {
    raw = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const block of content) {
      if (isJsonObject(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].trim() !== '') {
        parts.push(block['text'])
      }
    }
    raw = parts.join(' ')
  }
  const collapsed = redact(raw).replace(/\s+/g, ' ').trim()
  return collapsed ? truncateText(collapsed, BTW_MAX_TOOL_SUMMARY_CHARS) : undefined
}

function addUsage(acc: BtwUsageSummary, rawUsage: unknown): boolean {
  if (!isJsonObject(rawUsage)) return false
  let touched = false
  for (const key of USAGE_KEYS) {
    const v = rawUsage[key]
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue
    const rounded = Math.round(v)
    if (!Number.isSafeInteger(rounded)) continue
    acc[key] = (acc[key] ?? 0) + rounded
    touched = true
  }
  return touched
}

function collectAssistantMsgText(msg: Record<string, unknown>, redact: (text: string) => string): string | undefined {
  const content = msg['content']
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const block of content) {
    if (isJsonObject(block) && block['type'] === 'text' && typeof block['text'] === 'string' && block['text'] !== '') {
      texts.push(block['text'])
    }
  }
  return texts.length > 0 ? redact(texts.join('\n')) : undefined
}

/** Merge incoming tool-call updates in encounter order by `callId`. */
export function mergeToolCalls(existing: ReadonlyArray<BtwToolCallSummary>, updates: ReadonlyArray<BtwToolCallSummary>): BtwToolCallSummary[] {
  const out = existing.map((t) => ({ ...t }))
  if (updates.length === 0) return out
  const indexById = new Map(out.map((item, index) => [item.callId, index] as const))
  for (const item of updates) {
    const prevIdx = indexById.get(item.callId)
    if (prevIdx === undefined) {
      indexById.set(item.callId, out.length)
      out.push({ ...item })
      continue
    }
    const prev = out[prevIdx]!
    const summary = item.summary ?? prev.summary
    out[prevIdx] = {
      callId: item.callId,
      name: item.name !== '' && item.name !== '(unknown tool)' ? item.name : prev.name,
      status: item.status === 'done' || item.status === 'error' ? item.status : prev.status,
      ...(summary !== undefined ? { summary } : {}),
    }
  }
  return out
}

/** Extract delta tool-call updates from one `ConversationEntry` (`pi.assistant` or `pi.tool-result`). */
export function extractEntryToolUpdates(entry: ConversationEntry, redact: (text: string) => string): BtwToolCallSummary[] {
  if (!Array.isArray(entry.model)) return []
  const updates: BtwToolCallSummary[] = []
  if (entry.kind === 'pi.assistant') {
    for (let mi = 0; mi < entry.model.length; mi++) {
      const msg = entry.model[mi]
      if (!isJsonObject(msg) || msg['role'] !== 'assistant' || msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted' || !Array.isArray(msg['content'])) continue
      for (let bi = 0; bi < msg['content'].length; bi++) {
        const block = msg['content'][bi]
        if (!isJsonObject(block) || (block['type'] !== 'toolCall' && block['type'] !== 'tool_use')) continue
        updates.push({
          callId: nonEmpty(block['id']) ?? nonEmpty(block['callId']) ?? `${entry.id}:${mi}:${bi}`,
          name: nonEmpty(block['name']) ?? '(unknown tool)',
          status: 'running',
        })
      }
    }
  } else if (entry.kind === 'pi.tool-result') {
    for (let mi = 0; mi < entry.model.length; mi++) {
      const msg = entry.model[mi]
      if (!isJsonObject(msg) || (msg['role'] !== 'toolResult' && msg['role'] !== 'tool')) continue
      const summary = summarizeToolResultContent(msg['content'], redact)
      updates.push({
        callId: nonEmpty(msg['toolCallId']) ?? `${entry.id}:${mi}`,
        name: nonEmpty(msg['toolName']) ?? '(unknown tool)',
        status: msg['isError'] === true ? 'error' : 'done',
        ...(summary !== undefined ? { summary } : {}),
      })
    }
  }
  return updates
}

export interface ExtractedBtwTurnSnapshot { answer: string; toolCalls: BtwToolCallSummary[]; usage?: BtwUsageSummary; error?: string }

/** Extract redacted answer text, tool calls, accumulated usage, and trailing error text from post-baseline entries. */
export function extractBtwTurnSnapshot(turnEntries: ReadonlyArray<ConversationEntry>, redact: (text: string) => string): ExtractedBtwTurnSnapshot {
  const answerChunks: string[] = []
  let toolCalls: BtwToolCallSummary[] = []
  const usageAcc: BtwUsageSummary = {}
  let hasUsage = false
  let lastFailedMessage: string | undefined

  for (const entry of turnEntries) {
    if (entry.kind === 'pi.tool-result') { toolCalls = mergeToolCalls(toolCalls, extractEntryToolUpdates(entry, redact)); continue }
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    toolCalls = mergeToolCalls(toolCalls, extractEntryToolUpdates(entry, redact))
    for (const msg of entry.model) {
      if (!isJsonObject(msg) || msg['role'] !== 'assistant') continue
      if (addUsage(usageAcc, msg['usage'])) hasUsage = true
      if (msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted') {
        const rawErr = nonEmptyTrimmed(msg, 'errorMessage')
        if (rawErr !== undefined) lastFailedMessage = truncateText(redact(rawErr), BTW_MAX_ERROR_CHARS)
        continue
      }
      const chunk = collectAssistantMsgText(msg, redact)
      if (chunk !== undefined) answerChunks.push(chunk)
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
    if (!isJsonObject(msg) || msg['role'] !== 'assistant' || msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted') continue
    const chunk = collectAssistantMsgText(msg, redact)
    if (chunk !== undefined) chunks.push(chunk)
  }
  return chunks.join('\n\n').trim()
}

/** The initial cross-profile input contains a private upstream packet. Use the original question instead. */
export function extractBtwTurns(
  entries: readonly ConversationEntry[], session: { runId: string; question: string }, redact: (text: string) => string,
): BtwTurn[] {
  const turns: BtwTurn[] = []
  let question: string | undefined
  for (const entry of entries) {
    if (entry.kind === 'pi.reset') { turns.length = 0; question = undefined; continue }
    if (entry.kind === 'helmx.input') {
      const input = isJsonObject(entry.data) ? entry.data : undefined
      if (input?.['id'] === `btw:${session.runId}`) question = session.question
      else if (input?.['origin'] === 'human' && typeof input['text'] === 'string') {
        const text = input['text'].trim()
        // Only inputs placed by the running task are steers. Idle messages may also request whenBusy=steer.
        question = question && entry.taskId && input['whenBusy'] === 'steer' ? `${question}\n\n${text}` : text
      } else question = undefined
      continue
    }
    if (entry.kind !== 'pi.assistant' || question === undefined || !Array.isArray(entry.model)) continue
    for (const msg of entry.model) {
      if (!isJsonObject(msg) || msg['role'] !== 'assistant' || msg['stopReason'] !== 'stop') continue
      const answer = collectAssistantMsgText(msg, redact)?.trim()
      if (answer) turns.push({ id: entry.id, question: redact(question), answer })
      question = undefined
      break
    }
  }
  return turns
}

export interface UpstreamPlanContext {
  mode: string; draftTitle?: string; draftMarkdown?: string; approvedTitle?: string; approvedArtifactId?: string; approvedArtifactName?: string
}

export function parseUpstreamPlanView(raw: unknown): UpstreamPlanContext | undefined {
  if (!isJsonObject(raw)) return undefined
  const draftRaw = isJsonObject(raw['draft']) ? raw['draft'] : undefined
  const approvedRaw = isJsonObject(raw['approved']) ? raw['approved'] : undefined
  const draftTitle = nonEmptyTrimmed(draftRaw, 'title')
  const draftMarkdown = nonEmptyTrimmed(draftRaw, 'markdown')
  const approvedTitle = nonEmptyTrimmed(approvedRaw, 'title')
  const approvedArtifactId = nonEmptyTrimmed(approvedRaw, 'artifactId')
  const approvedArtifactName = nonEmptyTrimmed(approvedRaw, 'artifactName')
  if (draftMarkdown === undefined && approvedTitle === undefined && approvedArtifactId === undefined) return undefined
  return {
    mode: typeof raw['mode'] === 'string' ? raw['mode'] : 'normal',
    ...(draftTitle !== undefined ? { draftTitle } : {}),
    ...(draftMarkdown !== undefined ? { draftMarkdown } : {}),
    ...(approvedTitle !== undefined ? { approvedTitle } : {}),
    ...(approvedArtifactId !== undefined ? { approvedArtifactId } : {}),
    ...(approvedArtifactName !== undefined ? { approvedArtifactName } : {}),
  }
}

export interface CrossProfileBtwPromptInput {
  parentConversationId: number; parentProfileId: string; targetProfileId: string
  parentEntries: ReadonlyArray<ConversationEntry>; plan?: UpstreamPlanContext; question: string
  redact: (text: string) => string; maxTurns?: number; maxTranscriptChars?: number; maxPlanChars?: number
}

/** Build an anti-sycophancy `<upstream_context>` packet placed inside the cross-profile user message. */
export function buildCrossProfileBtwPrompt(input: CrossProfileBtwPromptInput): string {
  const maxTurns = input.maxTurns ?? BTW_UPSTREAM_CONTEXT_MAX_TURNS
  const maxTranscriptChars = input.maxTranscriptChars ?? BTW_UPSTREAM_TRANSCRIPT_MAX_CHARS
  const maxPlanChars = input.maxPlanChars ?? BTW_UPSTREAM_PLAN_MAX_CHARS
  const { redact } = input

  let resetIdx = -1
  for (let i = input.parentEntries.length - 1; i >= 0; i -= 1) {
    if (input.parentEntries[i]?.kind === 'pi.reset') { resetIdx = i; break }
  }
  const activeEntries = resetIdx >= 0 ? input.parentEntries.slice(resetIdx + 1) : input.parentEntries

  const neutralLines: string[] = []
  for (const entry of activeEntries) {
    if (entry.kind === 'helmx.input' && isJsonObject(entry.data)) {
      const rawText = nonEmptyTrimmed(entry.data, 'text')
      if (rawText) neutralLines.push(`${entry.data['origin'] === 'human' ? '[User]' : '[Input]'}: ${redact(rawText)}`)
    } else if (entry.kind === 'pi.assistant') {
      const assistantText = extractEntryAssistantText(entry, redact)
      if (assistantText) neutralLines.push(`[Parent @${input.parentProfileId}]: ${assistantText}`)
    }
  }

  const tail = neutralLines.slice(-Math.max(1, maxTurns))
  const boundedReverse: string[] = []
  let remaining = maxTranscriptChars
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const line = tail[i]!
    if (boundedReverse.length > 0 && line.length + 2 > remaining) break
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
  if (input.plan?.draftMarkdown !== undefined) {
    const titleAttr = input.plan.draftTitle !== undefined ? ` title="${escapeXml(redact(input.plan.draftTitle))}"` : ''
    packetLines.push(`<active_plan mode="${escapeXml(input.plan.mode)}"${titleAttr}>`, truncateText(redact(input.plan.draftMarkdown), maxPlanChars), '</active_plan>')
  }
  if (input.plan && (input.plan.approvedTitle !== undefined || input.plan.approvedArtifactId !== undefined)) {
    const attrs = [
      ...(input.plan.approvedTitle !== undefined ? [`title="${escapeXml(redact(input.plan.approvedTitle))}"`] : []),
      ...(input.plan.approvedArtifactId !== undefined ? [`artifact_id="${escapeXml(input.plan.approvedArtifactId)}"`] : []),
      ...(input.plan.approvedArtifactName !== undefined ? [`artifact_name="${escapeXml(redact(input.plan.approvedArtifactName))}"`] : []),
    ]
    packetLines.push(`<approved_plan ${attrs.join(' ')} />`)
  }
  packetLines.push('<transcript>', transcriptBody, '</transcript>', '</upstream_context>', '', input.question.trim())
  return packetLines.join('\n')
}

export interface FormatBtwJoinPayloadInput {
  fromProfileId: string; btwConversationId: number; turns: readonly BtwTurn[]; note?: string
}

export function formatBtwJoinPayload(input: FormatBtwJoinPayloadInput): string {
  const parts = [`<peer_assist from="@${escapeXml(input.fromProfileId)}" btw_conversation_id="${input.btwConversationId}">`]
  if (input.note) parts.push(`<human_note>${escapeXml(input.note)}</human_note>`)
  for (const turn of input.turns) {
    parts.push('<turn>', `<question>${escapeXml(turn.question)}</question>`, `<answer>${escapeXml(turn.answer)}</answer>`, '</turn>')
  }
  parts.push('</peer_assist>')
  const payload = parts.join('\n')
  if (payload.length > BTW_MAX_JOIN_PAYLOAD_CHARS) {
    throw new HelmxError('btw_report_too_large', `Report exceeds ${BTW_MAX_JOIN_PAYLOAD_CHARS} characters. Select fewer or shorter turns.`, 413)
  }
  return payload
}

export function summarizeBtwJoinPreview(input: { note?: string; turns: readonly BtwTurn[] }): string {
  const raw = input.note ?? input.turns[0]?.answer ?? ''
  return truncateText(raw.replace(/\s+/g, ' ').trim(), 180)
}
