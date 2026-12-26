/**
 * Per-conversation in-memory mirror (`ConversationMirror`) aggregating per-conversation tracker state
 * so `stopObserving` reclaims all state in a single `Map.delete`.
 */
import {
  omitUndefined,
  pickDefinedFields,
  MAX_CONTEXT_REFERENCES_PER_INPUT, isPlainObject,
  type ContextReference, type ConversationInput, type ConversationInputChannel,
  type ConversationLive, type InputOrigin, type QueuedConversationInput, type WhenBusy,
} from '@helmx/protocol'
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
  lastOutputAt?: number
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

export interface HelmxInputMeta {
  id?: string
  text?: string
  origin?: InputOrigin
  whenBusy?: WhenBusy
  createdAt?: number
  meta?: Record<string, unknown>
  attachments?: unknown
  references?: unknown
  channel?: unknown
}

export class ConversationMirror {
  detach: (() => void) | undefined
  attaching: Promise<void> | undefined
  live: LiveStateShape | undefined
  inbox: ReadonlyArray<InboxItemShape> | undefined
  trackedInputs = new Map<string, ConversationInput>()
  readonly submissionIndex = new Map<number, string>()
  runFirstEntry: number | undefined
  consumedInputs: Set<string> | undefined
  stagedContinueInputs: ConversationInput[] | undefined
  runTaskId: number | undefined
  settledRuns?: Set<number>
  lastEntryId?: number
  lastSettledRun: number | undefined
  settledInflight = 0
  settledError: unknown
  pendingSettlementDispatch: Promise<void> | undefined
  settledWaiters: Array<() => void> = []
  lastEmittedEntry = 0
  lastSeenEntryId = 0
  pendingLive: ConversationLive | 'dirty' | undefined
  liveTimer: ReturnType<typeof setTimeout> | undefined
  lastEmittedLive: ConversationLive | undefined
  lastEmittedInbox: ReadonlyArray<InboxItemShape> | undefined
  lastSummaryKey: string | undefined
  observeGeneration: symbol | undefined
  lastAssistantEntryId: number | undefined
  pendingAskCount = 0
  readonly steerListeners = new Set<() => void>()
  busyActive: 0 | 1 = 0
  busyCompactions = 0
  busyQueued: 0 | 1 = 0
  busySettling: 0 | 1 = 0
  queued?: { inbox: readonly InboxItemShape[]; inputs: QueuedConversationInput[] }

  track(input: ConversationInput): void {
    const existing = this.trackedInputs.get(input.id)
    this.trackedInputs.set(input.id, existing ? mergeInputMeta(existing, input) : input)
  }

  adoptInbox(items: readonly InboxItemShape[]): void {
    this.inbox = items
    for (const { mode, entry, id } of items) {
      if (mode === 'write' || entry?.kind !== 'helmx.input') continue
      const data = entry.data as HelmxInputMeta | undefined
      if (typeof data?.id !== 'string' || typeof data.text !== 'string') continue
      this.submissionIndex.set(id, data.id)
      this.track(inputFromMeta(data))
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
    for (const sub of this.live?.run?.inputs ?? []) {
      const id = this.submissionIndex.get(sub)
      if (id !== undefined) ids.add(id)
    }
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
      const data = entry?.data as HelmxInputMeta | undefined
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
    const ref = item as ContextReference
    const key = `${ref.provider}\u0000${ref.id}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider: ref.provider, id: ref.id, label: ref.label,
      ...pickDefinedFields(ref, 'hint', 'icon', 'target'),
    })
  }
  return out.length > 0 ? out : undefined
}

export function inputFromMeta(meta: HelmxInputMeta): ConversationInput {
  const channel = normalizeInputChannel(meta.channel)
  const references = normalizeContextReferences(meta.references)
  return {
    id: meta.id!,
    text: meta.text!,
    origin: meta.origin ?? 'human',
    ...(typeof meta.whenBusy === 'string' ? { whenBusy: meta.whenBusy } : {}),
    createdAt: meta.createdAt ?? Date.now(),
    ...(isPlainObject(meta.meta) ? { meta: meta.meta } : {}),
    ...(Array.isArray(meta.attachments) ? { attachments: meta.attachments as ConversationInput['attachments'] } : {}),
    ...(references !== undefined ? { references } : {}),
    ...(channel !== undefined ? { channel } : {}),
  }
}

export function mergeInputMeta(existing: ConversationInput, rebuilt: ConversationInput): ConversationInput {
  return {
    ...rebuilt,
    ...(existing.meta !== undefined && rebuilt.meta === undefined ? { meta: existing.meta } : {}),
    ...(existing.attachments !== undefined && rebuilt.attachments === undefined ? { attachments: existing.attachments } : {}),
    ...(existing.references !== undefined && rebuilt.references === undefined ? { references: existing.references } : {}),
    ...(existing.whenBusy !== undefined && rebuilt.whenBusy === undefined ? { whenBusy: existing.whenBusy } : {}),
    ...(existing.channel !== undefined && rebuilt.channel === undefined ? { channel: existing.channel } : {}),
  }
}
