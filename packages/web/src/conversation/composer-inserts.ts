import type { ContextReference } from '@helmx/protocol/browser'
import { normalizeDroppedArtifact, type DroppedArtifactDescriptor } from './composer-drag-drop.js'
import { normalizeContextReference } from './context-references.js'

const PENDING_TTL_MS = 15_000
const MAX_PENDING_CONVERSATIONS = 16
const MAX_PENDING_PER_CONVERSATION = 12

export interface ComposerInsertAttachment {
  readonly artifactId: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly sourceConversationId?: number
}
export interface ComposerInsertPayload {
  readonly conversationId: number
  readonly panel?: 'primary' | 'split'
  readonly references?: ReadonlyArray<ContextReference>
  readonly attachments?: ReadonlyArray<ComposerInsertAttachment>
  readonly insertText?: string
  readonly focus?: boolean
}
export interface NormalizedComposerInsertPayload {
  readonly conversationId: number
  readonly panel?: 'primary' | 'split'
  readonly references: ContextReference[]
  readonly attachments: DroppedArtifactDescriptor[]
  readonly insertText?: string
  readonly focus: boolean
}
export interface ComposerInsertTarget {
  readonly conversationId: number
  readonly panel: 'primary' | 'split'
  readonly isActive: () => boolean
  readonly apply: (payload: NormalizedComposerInsertPayload) => void
}

const insertTargets = new Set<ComposerInsertTarget>()
const pendingInserts = new Map<number, Array<{ readonly payload: NormalizedComposerInsertPayload; readonly expiresAt: number }>>()
let scheduledInsertFlushRaf: number | null = null

function cancelScheduledInsertFlush(): void {
  if (scheduledInsertFlushRaf !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(scheduledInsertFlushRaf)
  }
  scheduledInsertFlushRaf = null
}

function scheduleNextFrameInsertFlush(): void {
  if (scheduledInsertFlushRaf !== null || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return
  scheduledInsertFlushRaf = window.requestAnimationFrame(() => {
    scheduledInsertFlushRaf = null
    flushPendingComposerInserts()
  })
}

function pruneExpiredInserts(now: number): void {
  for (const [convId, queue] of pendingInserts.entries()) {
    const fresh = queue.filter((e) => e.expiresAt > now)
    if (fresh.length === 0) pendingInserts.delete(convId)
    else if (fresh.length !== queue.length) pendingInserts.set(convId, fresh)
  }
}

export function dispatchComposerInsert(raw: ComposerInsertPayload): boolean {
  if (!Number.isSafeInteger(raw.conversationId) || raw.conversationId <= 0) return false
  const references = (raw.references ?? []).map(normalizeContextReference).filter((r): r is ContextReference => r !== null)
  const attachments = (raw.attachments ?? []).map(normalizeDroppedArtifact).filter((a): a is DroppedArtifactDescriptor => a !== null)
  const hasText = typeof raw.insertText === 'string' && raw.insertText.trim() !== ''
  if (references.length === 0 && attachments.length === 0 && !hasText) return false

  const payload: NormalizedComposerInsertPayload = {
    conversationId: raw.conversationId,
    ...(raw.panel !== undefined ? { panel: raw.panel } : {}),
    references,
    attachments,
    ...(hasText ? { insertText: raw.insertText } : {}),
    focus: raw.focus !== false,
  }
  let hasTarget = false
  for (const target of insertTargets) {
    if (target.conversationId !== payload.conversationId || (payload.panel && payload.panel !== target.panel)) continue
    hasTarget = true
    if (target.isActive()) {
      deliverPending(target)
      target.apply(payload)
      return true
    }
  }
  const now = Date.now()
  pruneExpiredInserts(now)
  const next = [...(pendingInserts.get(payload.conversationId) ?? []), { payload, expiresAt: now + PENDING_TTL_MS }].slice(-MAX_PENDING_PER_CONVERSATION)
  pendingInserts.delete(payload.conversationId)
  pendingInserts.set(payload.conversationId, next)
  while (pendingInserts.size > MAX_PENDING_CONVERSATIONS) {
    const oldest = pendingInserts.keys().next().value
    if (oldest === undefined) break
    pendingInserts.delete(oldest)
  }
  if (hasTarget) scheduleNextFrameInsertFlush()
  return false
}

export function consumePendingComposerInserts(conversationId: number, panel?: 'primary' | 'split'): NormalizedComposerInsertPayload[] {
  pruneExpiredInserts(Date.now())
  const queue = pendingInserts.get(conversationId)
  if (!queue?.length) return []
  const matched: NormalizedComposerInsertPayload[] = []
  const remaining: typeof queue = []
  for (const entry of queue) {
    if (panel !== undefined && entry.payload.panel !== undefined && entry.payload.panel !== panel) remaining.push(entry)
    else matched.push(entry.payload)
  }
  if (remaining.length === 0) pendingInserts.delete(conversationId)
  else pendingInserts.set(conversationId, remaining)
  return matched
}

function deliverPending(target: ComposerInsertTarget): number {
  if (!pendingInserts.has(target.conversationId)) return 0
  const pending = consumePendingComposerInserts(target.conversationId, target.panel)
  for (const payload of pending) target.apply(payload)
  return pending.length
}

export function flushPendingComposerInserts(conversationId?: number, panel?: 'primary' | 'split'): number {
  let delivered = 0
  for (const target of insertTargets) {
    if (conversationId !== undefined && target.conversationId !== conversationId) continue
    if (panel !== undefined && target.panel !== panel) continue
    if (target.isActive()) delivered += deliverPending(target)
  }
  return delivered
}

export function registerComposerInsertTarget(target: ComposerInsertTarget): () => void {
  insertTargets.add(target)
  if (target.isActive()) deliverPending(target)
  return () => { insertTargets.delete(target) }
}

export function clearPendingComposerInserts(conversationId?: number): void {
  if (conversationId === undefined) {
    pendingInserts.clear()
    cancelScheduledInsertFlush()
  } else {
    pendingInserts.delete(conversationId)
    if (pendingInserts.size === 0) cancelScheduledInsertFlush()
  }
}
