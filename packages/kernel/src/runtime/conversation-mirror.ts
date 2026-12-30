/**
 * Per-conversation in-memory mirror (`ConversationMirror`) aggregating per-conversation tracker state
 * so `stopObserving` reclaims all state in a single `Map.delete`.
 */
import {
  contextReferenceKey,
  omitUndefined,
  isContextReference,
  MAX_CONTEXT_REFERENCES_PER_INPUT, isJsonObject, isPlainObject,
  type ContextReference, type ConversationInput, type ConversationInputChannel,
  type ConversationLive, type HubActivityCounts, type InputOrigin, type QueuedConversationInput, type QuietReplyGuard, type WhenBusy,
} from '@helmx/protocol'
import { QuietReading } from './quiet-reading.js'
import { contextReferenceViolation } from '../shared/conversation-shape.js'
import type { LiveCompactionFailureShape, LiveCompactionShape } from './context-usage.js'

export interface LiveToolShape {
  callId: string
  name: string
  status: string
  taskId?: number
  arguments?: unknown
  output?: string
  droppedBytes?: number
  droppedLines?: number
  startedAt?: number
}

export interface LiveStateShape {
  run?: { taskId: number; inputs: number[]; turns?: number; first?: number }
  generation?: { attempt?: unknown; message?: unknown; retry?: unknown; deferred?: unknown }
  tools?: LiveToolShape[]
  nestedTools?: LiveToolShape[]
  runFailure?: { taskId: number; inputs: number[]; reason: string; detail?: string; first?: number }
  compactions?: LiveCompactionShape[]
  compactionFailure?: LiveCompactionFailureShape
}

export interface InboxItemShape {
  id: number
  mode: 'steer' | 'followUp' | 'write'
  content?: unknown
  entry?: { kind?: string; data?: unknown }
}

export const emptyActivity = (): HubActivityCounts => ({
  activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0,
})

export const isQuietTurn = (inputs: readonly ConversationInput[]) =>
  inputs.length > 0 && inputs.every(input => input.origin === 'agent' && input.quiet === true)

export const isInternalTurn = (inputs: readonly ConversationInput[]) =>
  inputs.length > 0 && inputs.every(input => input.origin === 'agent' && (input.quiet || input.quietCompletion))

export class ConversationMirror {
  observationUsers = 0
  detach: (() => void) | undefined
  attaching: Promise<void> | undefined
  live: LiveStateShape | undefined
  inbox: ReadonlyArray<InboxItemShape> | undefined
  trackedInputs = new Map<string, ConversationInput>()
  readonly submissionIndex = new Map<number, string>()
  runFirstEntry: number | undefined
  readonly quietReading = new QuietReading()
  readingTurnId: number | undefined
  standaloneReply = false
  consumedInputs: Set<string> | undefined
  stagedContinueInputs: ConversationInput[] | undefined
  runTaskId: number | undefined
  settledRuns?: Set<number>
  lastEntryId?: number
  lastSettledRun: number | undefined
  lastSettlementFlag: 'quiet' | 'quietCompletion' | undefined
  replyGuard?: QuietReplyGuard
  replyRequested = false
  settledInflight = 0
  settledError: unknown
  pendingSettlementDispatch: Promise<void> | undefined
  settledWaiters: Array<() => void> = []
  lastEmittedEntry = 0
  pendingLive: ConversationLive | 'dirty' | undefined
  liveTimer: ReturnType<typeof setTimeout> | undefined
  lastEmittedLive: ConversationLive | undefined
  lastEmittedInbox: ReadonlyArray<InboxItemShape> | undefined
  lastSummaryKey: string | undefined
  observeGeneration: symbol | undefined
  lastAssistantEntryId: number | undefined
  pendingAskCount = 0
  readonly steerListeners = new Set<() => void>()
  readonly activity = emptyActivity()
  queued?: { inbox: readonly InboxItemShape[]; inputs: QueuedConversationInput[] }

  get canReleaseObservation(): boolean {
    const { live, lastEmittedLive } = this
    return this.attaching === undefined && this.observationUsers === 0 &&
      !live?.run && (!live?.runFailure || live.runFailure.reason === 'aborted') &&
      !live?.generation && !live?.tools?.length && !live?.nestedTools?.length &&
      !live?.compactions?.length && !live?.compactionFailure && !this.inbox?.length &&
      this.pendingAskCount === 0 && this.steerListeners.size === 0 && this.trackedInputs.size === 0 &&
      this.submissionIndex.size === 0 && !this.consumedInputs && !this.stagedContinueInputs &&
      !this.replyGuard && !this.replyRequested && !this.quietReading.hasPendingVisibility &&
      this.settledInflight === 0 && this.settledError === undefined && !this.pendingSettlementDispatch &&
      !this.settledWaiters.length && !this.liveTimer && !this.pendingLive &&
      (!lastEmittedLive || (!lastEmittedLive.text && !lastEmittedLive.thinking && !lastEmittedLive.generation &&
        !lastEmittedLive.tools.length && !lastEmittedLive.queuedInputs?.length))
  }

  track(input: ConversationInput): void {
    const existing = this.trackedInputs.get(input.id)
    if (!existing) {
      this.trackedInputs.set(input.id, input)
      return
    }
    const merged = { ...input }
    for (const key of ['meta', 'attachments', 'references', 'whenBusy', 'channel'] as const) {
      if (input[key] === undefined && existing[key] !== undefined) Object.assign(merged, { [key]: existing[key] })
    }
    this.trackedInputs.set(input.id, merged)
  }

  adoptInbox(items: readonly InboxItemShape[]): void {
    this.inbox = items
    for (const { mode, entry, id } of items) {
      const input = mode !== 'write' && inputOf(entry)
      if (!input) continue
      this.submissionIndex.set(id, input.id)
      this.track(input)
    }
  }

  adoptContinued(inputs: readonly ConversationInput[]): void {
    for (const input of inputs) {
      this.track(input)
      this.consume(input.id)
    }
  }

  consume(requestId: string): ConversationInput | undefined {
    const input = this.trackedInputs.get(requestId)
    if (!input || this.consumedInputs?.has(requestId)) return
    ;(this.consumedInputs ??= new Set()).add(requestId)
    return input
  }

  private inputs(ids: Iterable<string>): ConversationInput[] {
    const out: ConversationInput[] = []
    for (const id of ids) {
      const input = this.trackedInputs.get(id)
      if (input) out.push(input)
    }
    return out
  }

  takeConsumed(): ConversationInput[] {
    const ids = this.consumedInputs
    if (!ids) return []
    this.consumedInputs = undefined
    const out = this.inputs(ids)
    for (const [sub, id] of this.submissionIndex) if (ids.has(id)) this.submissionIndex.delete(sub)
    for (const id of ids) this.trackedInputs.delete(id)
    return out
  }

  currentInputs(abortInbox?: ReadonlySet<string>): ConversationInput[] {
    // Hooks see consumed inputs first. Abort follows SDK run order and leaves queued drafts alone.
    const ids = new Set(abortInbox ? undefined : this.consumedInputs)
    let awaitingBinding = false
    for (const sub of this.live?.run?.inputs ?? []) {
      const id = this.submissionIndex.get(sub)
      if (id !== undefined) ids.add(id)
      else awaitingBinding = true
    }
    // Registration precedes admission. Drafts still awaiting commit cannot contribute to an already bound run.
    if (!awaitingBinding && !abortInbox) return this.inputs(ids)
    if (abortInbox) for (const id of this.consumedInputs ?? []) ids.add(id)
    const bound = new Set(this.submissionIndex.values())
    for (const id of this.trackedInputs.keys()) if (!bound.has(id) && !abortInbox?.has(id)) ids.add(id)
    return this.inputs(ids)
  }

  retainInbox(aborting = false): ConversationInput[] {
    const submissions = new Set<number>()
    const requests = new Set<string>()
    for (const { id, mode, entry } of this.inbox ?? []) {
      if (mode === 'write') continue
      submissions.add(id)
      const data = entry?.data as { id?: unknown } | undefined
      const request = entry?.kind === 'helmx.input' && typeof data?.id === 'string' ? data.id : this.submissionIndex.get(id)
      if (request !== undefined) requests.add(request)
    }
    const consumed = aborting ? this.currentInputs(requests) : []
    for (const [sub, id] of this.submissionIndex) {
      if (!submissions.has(sub) || (aborting && !requests.has(id))) this.submissionIndex.delete(sub)
    }
    if (aborting) {
      // Rebuild in inbox order, including items that arrived before their submission was bound.
      this.trackedInputs = new Map(this.inputs(requests).map(input => [input.id, input]))
      if (this.inbox) this.adoptInbox(this.inbox)
    } else {
      for (const id of this.trackedInputs.keys()) if (!requests.has(id)) this.trackedInputs.delete(id)
    }
    return consumed
  }
}

const optChannelField = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' && v.length <= 256 ? v : undefined

export function normalizeInputChannel(raw: unknown): ConversationInputChannel | undefined {
  if (!isPlainObject(raw)) return undefined
  const pluginId = raw['pluginId']
  if (typeof pluginId !== 'string' || pluginId.trim() === '') return undefined
  const externalMessageId = optChannelField(raw['externalMessageId'])
  const externalThreadId = optChannelField(raw['externalThreadId'])
  const senderName = optChannelField(raw['senderName'])
  return {
    pluginId,
    ...omitUndefined({ externalMessageId, externalThreadId, senderName }),
  }
}

export function normalizeContextReferences(raw: unknown): ContextReference[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ContextReference[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MAX_CONTEXT_REFERENCES_PER_INPUT) break
    if (contextReferenceViolation(item) !== null) continue
    if (!isContextReference(item)) continue
    const ref = item
    const key = contextReferenceKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    // Durable transaction documents can be proxies, so copy the two nested value objects explicitly.
    out.push({ ...ref, ...(ref.range && { range: { ...ref.range } }), ...(ref.quote && { quote: { ...ref.quote } }) })
  }
  return out.length > 0 ? out : undefined
}

export function isBackgroundInput(data: unknown) {
  return isPlainObject(data) && data.origin === 'agent' && (data.quiet === true ||
    (isPlainObject(data.meta) && typeof data.meta.renderer === 'string'))
}

export function publicInputOrigin(value: unknown): InputOrigin {
  return value === 'agent' || value === 'trigger' ? value : 'human'
}

/** One decoder for committed entries, startup recovery and the live inbox. */
export function inputOf(entry: { kind?: string; data?: unknown } | undefined, previewAt?: number): ConversationInput | undefined {
  if (entry?.kind !== 'helmx.input') return undefined
  const preview = previewAt !== undefined
  const valid = preview ? isPlainObject : isJsonObject
  if (!valid(entry.data)) return undefined
  const { id, text, origin, createdAt, whenBusy, meta, attachments, references, channel } = entry.data
  if (typeof id !== 'string' || typeof text !== 'string') return undefined
  return omitUndefined({
    id, text,
    quiet: origin === 'agent' && entry.data.quiet === true ? true as const : undefined,
    quietCompletion: origin === 'agent' && entry.data.quietCompletion === true ? true as const : undefined,
    origin: preview ? publicInputOrigin(origin) : (origin ?? 'human') as InputOrigin,
    createdAt: preview ? (typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : previewAt) : (createdAt ?? Date.now()) as number,
    whenBusy: !preview && typeof whenBusy === 'string' ? whenBusy as WhenBusy : undefined,
    meta: isPlainObject(meta) ? meta : undefined,
    attachments: Array.isArray(attachments) && (!preview || attachments.length) ? attachments : undefined,
    references: normalizeContextReferences(references),
    channel: normalizeInputChannel(channel),
  })
}
