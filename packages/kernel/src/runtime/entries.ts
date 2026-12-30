import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import { boundOutput } from '@earendil-works/chord/output'
import type { Conversation, EntryId, EntryRecord } from '@earendil-works/pi-durable'
import {
  pickDefinedFields,
  HelmxError,
  isPlainObject,
  type ConversationEntry,
  type ConversationLive,
  type ConversationLiveGeneration,
  type ConversationLiveMessage,
  type ConversationLiveModelIdentity,
  type QueuedConversationInput,
} from '@helmx/protocol'
import { stampedSource } from './quiet-reading.js'
import { inputOf, type LiveStateShape, type LiveToolShape } from './conversation-mirror.js'

export interface EntryRecordLike {
  readonly id: number
  readonly kind: string
  readonly model?: readonly unknown[]
  readonly data?: unknown
  readonly byTaskId?: number
}

export interface ObservedLiveGeneration {
  readonly taskId: number
  readonly attempt: number
  readonly model: ConversationLiveModelIdentity
}

export interface InboxItemLike {
  readonly id: number | string
  readonly mode?: string
  readonly entry?: { kind?: string; data?: unknown }
}

function assertJsonUsable(value: unknown, path: string, seen: WeakSet<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new HelmxError('invalid_json_value', `entry.${path} contains a non-finite number and cannot be published as a JSON event`, 500)
    return
  }
  if (typeof value !== 'object') throw new HelmxError('invalid_json_value', `entry.${path} contains a non-JSON value (${typeof value})`, 500)
  const obj = value as object
  if (seen.has(obj)) throw new HelmxError('invalid_json_value', `entry.${path} contains a circular reference`, 500)
  seen.add(obj)
  try {
    if (Array.isArray(obj)) { obj.forEach((item, i) => assertJsonUsable(item, `${path}[${i}]`, seen)); return }
    const proto = Object.getPrototypeOf(obj)
    if (proto !== Object.prototype && proto !== null) {
      throw new HelmxError('invalid_json_value', `entry.${path} contains a non-JSON object (${proto.constructor?.name ?? 'unknown'})`, 500)
    }
    for (const [k, item] of Object.entries(obj)) {
      if (item === undefined) throw new HelmxError('invalid_json_value', `entry.${path}.${k} contains undefined`, 500)
      assertJsonUsable(item, `${path}.${k}`, seen)
    }
  } finally { seen.delete(obj) }
}

export function inputDeliveryTime(record: EntryRecordLike): number | undefined {
  const user = record.model?.find(msg => isPlainObject(msg) && msg.role === 'user')
  const at = isPlainObject(user) ? user.timestamp : undefined
  return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 ? at : undefined
}

export function toConversationEntry(record: EntryRecordLike): ConversationEntry {
  if (!Number.isSafeInteger(record.id) || record.id <= 0) throw new HelmxError('invalid_json_value', 'entry.id must be a positive safe integer', 500)
  if (typeof record.kind !== 'string') throw new HelmxError('invalid_json_value', `entry.kind must be string, got ${typeof record.kind}`, 500)
  const taskId = typeof record.byTaskId === 'number' && Number.isInteger(record.byTaskId) && record.byTaskId > 0 ? record.byTaskId : undefined
  const quiet = record.kind === 'helmx.input'
    ? isPlainObject(record.data) && record.data.origin === 'agent' && record.data.quiet === true
    : record.kind === 'pi.assistant' && record.model?.some(m => isPlainObject(m) && m.role === 'assistant' && m.helmxQuiet === true)
  const replySource = record.kind === 'pi.assistant' && !quiet && stampedSource(record.model)
  // The delivery timestamp must survive views that omit the user model message.
  const deliveredAt = record.kind === 'helmx.input' || record.kind === 'pi.user' ? inputDeliveryTime(record) : undefined
  const entry: ConversationEntry = {
    id: record.id, kind: record.kind,
    ...(replySource && { replySource, readingTurnId: record.id }),
    ...(quiet ? { quiet: true } : {}),
    ...(record.data !== undefined ? { data: record.data } : {}),
    ...(record.model !== undefined ? { model: [...record.model] } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(deliveredAt !== undefined ? { createdAt: deliveredAt } : {}),
  }
  assertJsonUsable(entry, 'payload', new WeakSet())
  return entry
}

const normalizeThinking = (v: unknown): string | undefined => {
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t && t.toLowerCase() !== 'off' ? t : undefined
}

function buildModelIdentity(provider: string, model: string, thinkingLevel: string | undefined): ConversationLiveModelIdentity | undefined {
  const p = provider.trim(), m = model.trim()
  return p && m ? { provider: p, model: m, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) } : undefined
}

function liveModelOf(message: unknown, fallback?: ConversationLiveModelIdentity): ConversationLiveModelIdentity | undefined {
  if (message && typeof message === 'object') {
    const m = message as Record<string, unknown>
    if (typeof m['provider'] === 'string' && typeof m['model'] === 'string') {
      const pThink = typeof m['providerThinkingLevel'] === 'string' && m['providerThinkingLevel'].trim() ? m['providerThinkingLevel'] : undefined
      const mThink = typeof m['thinkingLevel'] === 'string' && m['thinkingLevel'].trim() ? m['thinkingLevel'] : undefined
      const thinking = pThink !== undefined || mThink !== undefined ? normalizeThinking(pThink ?? mThink) : normalizeThinking(fallback?.thinkingLevel)
      const built = buildModelIdentity(m['provider'], m['model'], thinking)
      if (built) return built
    }
  }
  return fallback ? buildModelIdentity(fallback.provider, fallback.model, normalizeThinking(fallback.thinkingLevel)) : undefined
}

function liveBlocksOf(message: unknown) {
  let text = '', thinking = ''
  const content = message && typeof message === 'object' ? (message as { content?: unknown }).content : undefined
  if (!Array.isArray(content)) return { text, thinking }
  const blocks: ConversationLiveMessage['content'] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const b = raw as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') {
      text += b.text
      blocks.push({ type: 'text', text: b.text })
    } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
      thinking += b.thinking
      blocks.push({ type: 'thinking', thinking: b.thinking })
    } else if (b.type === 'toolCall' && typeof b.name === 'string') blocks.push({ type: 'toolCall', name: b.name, ...('arguments' in b ? { arguments: b.arguments } : {}) })
  }
  if (blocks.length === 0) return { text, thinking }
  const out = (message as { usage?: { output?: unknown } }).usage?.output
  const projected = { content: blocks, ...(typeof out === 'number' && Number.isFinite(out) && out > 0 ? { usage: { output: out } } : {}) }
  return { text, thinking, projected }
}

export function liveGenerationOf(
  generation: { attempt?: unknown; message?: unknown } | undefined,
  runTaskId: unknown,
  observedModel?: ConversationLiveModelIdentity,
  blocks?: ReturnType<typeof liveBlocksOf>,
): ConversationLiveGeneration | undefined {
  if (!generation || typeof generation !== 'object') return undefined
  const { attempt, message: rawMsg } = generation
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt <= 0) return undefined
  if (typeof runTaskId !== 'number' || !Number.isInteger(runTaskId) || runTaskId <= 0) return undefined
  const model = liveModelOf(rawMsg, observedModel)
  const message = (blocks ?? liveBlocksOf(rawMsg)).projected
  return { taskId: runTaskId, attempt, ...(model !== undefined ? { model } : {}), ...(message !== undefined ? { message } : {}) }
}

export function deriveQueuedInputs(inboxItems: ReadonlyArray<InboxItemLike> | undefined, fallbackCreatedAt: number): QueuedConversationInput[] {
  const out: QueuedConversationInput[] = []
  for (const item of inboxItems ?? []) {
    if (item.mode !== 'steer' && item.mode !== 'followUp') continue
    const submissionId = Number(item.id)
    if (!Number.isSafeInteger(submissionId) || submissionId <= 0) continue
    const input = inputOf(item.entry, fallbackCreatedAt)
    if (input) out.push({ ...input, submissionId, mode: item.mode })
  }
  return out.sort((a, b) => (a.mode === 'steer' ? 0 : 1) - (b.mode === 'steer' ? 0 : 1))
}

/** Enrich the mirror at observation time, before live frames are coalesced or sampled for reconnect. */
export function observeLiveTools(
  live: LiveStateShape | undefined,
  assistant: EntryRecordLike | undefined,
  previous?: LiveStateShape,
  observedAt?: number,
): LiveStateShape | undefined {
  if (!live?.tools?.length && !live?.nestedTools?.length) return live
  const now = observedAt ?? Date.now()
  const sameRound = previous?.run?.taskId === live.run?.taskId && previous?.run?.turns === live.run?.turns
  // The same model-issued ID can occur more than once. Consume native arguments in call
  // order, then use pi's execution identity when a later frame contains only part of the round.
  type Call = Pick<LiveToolShape, 'name' | 'arguments' | 'taskId'>
  const inputs = new Map<string, Call[]>()
  const remember = (id: string, call: Call) => {
    const calls = inputs.get(id)
    if (calls) calls.push(call)
    else inputs.set(id, [call])
  }
  if (assistant !== undefined) {
    for (const message of assistant.model ?? []) {
      if (!isPlainObject(message) || !Array.isArray(message['content'])) continue
      for (const block of message['content']) {
        if (!isPlainObject(block) || block['type'] !== 'toolCall' || typeof block['id'] !== 'string' || typeof block['name'] !== 'string') continue
        remember(block.id, { name: block.name, arguments: block.arguments })
      }
    }
  } else if (sameRound) {
    for (const slot of previous?.tools ?? []) remember(slot.callId, slot)
  }
  // pi task IDs distinguish parallel and nested executions even if the model reuses a call ID.
  const running = new Map<number, LiveToolShape>()
  if (sameRound) {
    for (const slot of [...(previous?.tools ?? []), ...(previous?.nestedTools ?? [])]) {
      if (slot.status === 'running' && slot.taskId !== undefined) running.set(slot.taskId, slot)
    }
  }
  function observe(slot: LiveToolShape): LiveToolShape {
    if (slot.status !== 'running' || slot.taskId === undefined) return slot
    const prior = running.get(slot.taskId)
    // A replay can clear progress while keeping the same running task.
    const cleared = (prior?.output || prior?.droppedBytes || prior?.droppedLines) && !slot.output && !slot.droppedBytes && !slot.droppedLines
    const continuous = !cleared && prior?.callId === slot.callId && prior.name === slot.name
    return { ...slot, startedAt: continuous ? prior.startedAt ?? now : now }
  }
  const tools = live.tools?.map((slot) => {
    const calls = inputs.get(slot.callId)
    const index = calls?.findIndex(call => call.name === slot.name &&
      (call.taskId === undefined || slot.taskId === undefined || call.taskId === slot.taskId)) ?? -1
    const input = calls && index >= 0 ? calls.splice(index, 1)[0]?.arguments : undefined
    return observe(slot.arguments === undefined && input !== undefined ? { ...slot, arguments: input } : slot)
  })
  return { ...live, tools, nestedTools: live.nestedTools?.map(observe) }
}

type LiveToolSlot = LiveToolShape & { input?: unknown }

// Live deltas replace the entire tools array, so parallel calls share a preview budget.
const LIVE_OUTPUT_BYTES = 32 * 1024
const TOOL_OUTPUT_BYTES = 4 * 1024

export function deriveConversationLive(
  conversationId: number,
  live: {
    generation?: { attempt?: unknown; message?: unknown }
    run?: { taskId?: unknown }
    tools?: ReadonlyArray<LiveToolSlot>
    nestedTools?: ReadonlyArray<LiveToolSlot>
  } | undefined,
  updatedAt: number,
  inboxItems?: ReadonlyArray<InboxItemLike>,
  precomputedQueuedInputs?: QueuedConversationInput[],
  activeObserved?: ObservedLiveGeneration,
  redact: (text: string) => string = (text) => text,
): ConversationLive {
  const src = live ?? {}
  const tools: ConversationLive['tools'] = []
  const slots = [...(src.tools ?? []), ...(src.nestedTools ?? [])]
  const streams = slots.filter((slot) => slot?.status === 'running' && slot.output).length
  const maxBytes = Math.min(TOOL_OUTPUT_BYTES, Math.floor(LIVE_OUTPUT_BYTES / Math.max(1, streams)))
  for (const slot of slots) {
    if (typeof slot?.callId !== 'string' || typeof slot?.name !== 'string') continue
    const input = 'arguments' in slot ? slot.arguments : slot.input
    // Redact the full pi window before cutting a tail through a potential credential.
    const result = slot.status === 'running' && typeof slot.output === 'string' && slot.output
      ? boundOutput(redact(slot.output), { retain: 'tail', maxBytes, maxLines: 64 }).text
      : undefined
    tools.push({
      callId: slot.callId, toolName: slot.name, status: slot.status === 'done' ? 'done' : 'running',
      ...(input !== undefined ? { input } : {}), ...(result ? { result } : {}),
      ...(slot.status === 'running' ? pickDefinedFields(slot, 'startedAt') : {}),
    })
  }
  const blocks = liveBlocksOf(src.generation?.message)
  const { text, thinking } = blocks
  const runTaskId = src.run?.taskId
  const matchingActive = activeObserved && typeof runTaskId === 'number' && Number.isInteger(runTaskId) && runTaskId > 0 && activeObserved.taskId === runTaskId ? activeObserved : undefined
  const rawGen = src.generation ?? (matchingActive ? { attempt: matchingActive.attempt } : undefined)
  const generation = liveGenerationOf(rawGen, runTaskId, matchingActive && rawGen?.attempt === matchingActive.attempt ? matchingActive.model : undefined, blocks)
  const queuedInputs = precomputedQueuedInputs ?? deriveQueuedInputs(inboxItems, updatedAt)
  return {
    conversationId, text,
    ...(thinking ? { thinking } : {}), tools,
    ...(generation !== undefined ? { generation } : {}),
    ...(queuedInputs.length > 0 ? { queuedInputs } : {}),
    updatedAt,
  }
}

export function textContentOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return (content as Array<{ type?: string; text?: string }>).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n')
}

export function entryModelText(entry: { model?: ReadonlyArray<unknown> }): string {
  const first = entry.model?.[0]
  return textContentOf(first && typeof first === 'object' ? (first as { content?: unknown }).content : undefined)
}

export function assistantTextOfModel(model: ReadonlyArray<unknown> | undefined): string {
  if (!Array.isArray(model)) return ''
  const out: string[] = []
  for (const m of model) {
    const blocks = m && typeof m === 'object' ? (m as { content?: unknown }).content : undefined
    if (!Array.isArray(blocks)) continue
    for (const b of blocks) {
      if (b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string') {
        out.push((b as { text: string }).text)
      }
    }
  }
  return out.join('\n')
}

export function assistantTextOfEntry(entry: { kind: string; model?: ReadonlyArray<unknown> } | undefined): string {
  return entry?.kind === 'pi.assistant' ? assistantTextOfModel(entry.model) : ''
}

export async function readEntryById(
  conversation: Pick<Conversation, 'entries'>, entryId: EntryId, context: Context = BACKGROUND_CONTEXT,
): Promise<EntryRecord | undefined> {
  if (typeof conversation.entries !== 'function') return undefined
  const item = (await conversation.entries({ minEntryId: entryId, maxEntryId: entryId, order: 'ascending' }, 1, undefined, context)).items[0]
  return item?.id === entryId ? item : undefined
}
