/**
 * Per-conversation in-memory mirror (`ConversationMirror`) aggregating per-conversation tracker state
 * so `stopObserving` reclaims all state in a single `Map.delete`.
 */
import {
  MAX_CONTEXT_REFERENCES_PER_INPUT, isPlainObject,
  type ContextReference, type ConversationInput, type ConversationInputChannel,
  type ConversationLive, type InputOrigin, type QueuedConversationInput, type WhenBusy,
} from '@helmx/protocol'
import { contextReferenceViolation } from '../shared/conversation-shape.js'
import type { LiveCompactionFailureShape, LiveCompactionShape } from './context-usage.js'

export interface LiveStateShape {
  run?: { taskId: number; inputs: number[]; turns?: number; first?: number }
  generation?: { attempt?: unknown; message?: unknown; retry?: unknown; deferred?: unknown }
  tools?: Array<{ callId: string; name: string; status: string; arguments?: unknown; output?: string }>
  nestedTools?: Array<{ callId: string; name: string; status: string; arguments?: unknown; output?: string }>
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

export interface ConversationMirror {
  detach: (() => void) | undefined
  attaching: Promise<void> | undefined
  live: LiveStateShape | undefined
  inbox: ReadonlyArray<InboxItemShape> | undefined
  trackedInputs: Map<string, ConversationInput>
  submissionIndex: Map<number, string>
  runFirstEntry: number | undefined
  consumedInputs: Set<string> | undefined
  stagedContinueInputs: ConversationInput[] | undefined
  runTaskId: number | undefined
  settledRunOrder: string[]
  lastSettledRun: number | undefined
  settledInflight: number
  settledError: unknown
  pendingSettlementDispatch: Promise<void> | undefined
  settledWaiters: Array<() => void>
  lastEmittedEntry: number
  lastSeenEntryId: number
  pendingLive: ConversationLive | undefined
  liveDirty: boolean
  liveTimer: ReturnType<typeof setTimeout> | undefined
  lastEmittedLive: ConversationLive | undefined
  lastEmittedInbox: ReadonlyArray<InboxItemShape> | undefined
  cachedQueuedInbox: ReadonlyArray<InboxItemShape> | undefined
  cachedQueuedInputs: QueuedConversationInput[] | undefined
  lastSummaryKey: string | undefined
  observeGeneration: symbol | undefined
  lastAssistantEntryId: number | undefined
  pendingAskCount: number
  steerListeners: Set<() => void>
  busyActive: 0 | 1
  busyCompactions: number
  busyQueued: 0 | 1
  busySettling: 0 | 1
}

export function createConversationMirror(): ConversationMirror {
  return {
    detach: undefined, attaching: undefined, live: undefined, inbox: undefined,
    trackedInputs: new Map(), submissionIndex: new Map(),
    runFirstEntry: undefined, consumedInputs: undefined, stagedContinueInputs: undefined,
    runTaskId: undefined, settledRunOrder: [], lastSettledRun: undefined,
    settledInflight: 0, settledError: undefined, pendingSettlementDispatch: undefined, settledWaiters: [],
    lastEmittedEntry: 0, lastSeenEntryId: 0,
    pendingLive: undefined, liveDirty: false, liveTimer: undefined,
    lastEmittedLive: undefined, lastEmittedInbox: undefined,
    cachedQueuedInbox: undefined, cachedQueuedInputs: undefined,
    lastSummaryKey: undefined, observeGeneration: undefined,
    lastAssistantEntryId: undefined,
    pendingAskCount: 0, steerListeners: new Set(),
    busyActive: 0, busyCompactions: 0, busyQueued: 0, busySettling: 0,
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
    ...(externalMessageId !== undefined ? { externalMessageId } : {}),
    ...(externalThreadId !== undefined ? { externalThreadId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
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
      ...(ref.hint !== undefined ? { hint: ref.hint } : {}),
      ...(ref.icon !== undefined ? { icon: ref.icon } : {}),
      ...(ref.target !== undefined ? { target: ref.target } : {}),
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
