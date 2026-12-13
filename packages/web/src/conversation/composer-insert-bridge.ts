/**
 * Lightweight, conversation- and panel-scoped bridge for inserting references,
 * authorized attachments, or quoted text into an active Composer without
 * overwriting existing draft text or entering historical-edit mode.
 *
 * Designed jointly for Workbench/Preview ("quote selection / send to Composer")
 * and active Composer mounting:
 * - If the target conversation's visible & staged Composer is mounted, delivery is immediate.
 * - If not mounted yet (e.g. caller just invoked `openTarget`), payloads wait in a
 *   bounded per-conversation TTL queue and flush on mount/wake.
 *
 * Exports only pure functions and TS types (Fast Refresh compliant, SSR safe).
 */
import type { ContextReference } from '@helmx/protocol/browser'
import {
  normalizeDroppedArtifact,
  type DroppedArtifactDescriptor,
} from './composer-drag-drop.js'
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

interface PendingEntry {
  readonly payload: NormalizedComposerInsertPayload
  readonly expiresAt: number
}

const targets = new Set<ComposerInsertTarget>()
const pendingByConversation = new Map<number, PendingEntry[]>()
let scheduledFlushRaf: number | null = null

function cancelScheduledFlush(): void {
  if (scheduledFlushRaf !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(scheduledFlushRaf)
  }
  scheduledFlushRaf = null
}

function scheduleNextFrameFlush(): void {
  if (scheduledFlushRaf !== null || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
    return
  }
  scheduledFlushRaf = window.requestAnimationFrame(() => {
    scheduledFlushRaf = null
    flushPendingComposerInserts()
  })
}

function normalizeInsertPayload(raw: ComposerInsertPayload): NormalizedComposerInsertPayload | null {
  if (!Number.isSafeInteger(raw.conversationId) || raw.conversationId <= 0) return null

  const references: ContextReference[] = []
  for (const ref of raw.references ?? []) {
    const normalized = normalizeContextReference(ref)
    if (normalized !== null) references.push(normalized)
  }

  const attachments: DroppedArtifactDescriptor[] = []
  for (const att of raw.attachments ?? []) {
    const normalized = normalizeDroppedArtifact(att)
    if (normalized !== null) attachments.push(normalized)
  }

  const hasText = typeof raw.insertText === 'string' && raw.insertText.trim() !== ''
  if (references.length === 0 && attachments.length === 0 && !hasText) return null

  return {
    conversationId: raw.conversationId,
    ...(raw.panel !== undefined ? { panel: raw.panel } : {}),
    references,
    attachments,
    ...(hasText ? { insertText: raw.insertText } : {}),
    focus: raw.focus !== false,
  }
}

function pruneExpired(now: number): void {
  for (const [convId, queue] of pendingByConversation.entries()) {
    const fresh = queue.filter((entry) => entry.expiresAt > now)
    if (fresh.length === 0) pendingByConversation.delete(convId)
    else if (fresh.length !== queue.length) pendingByConversation.set(convId, fresh)
  }
}

function findMatchingTarget(payload: Pick<NormalizedComposerInsertPayload, 'conversationId' | 'panel'>): ComposerInsertTarget | undefined {
  for (const target of targets) {
    if (target.conversationId !== payload.conversationId) continue
    if (payload.panel !== undefined && target.panel !== payload.panel) continue
    if (target.isActive()) return target
  }
  return undefined
}

function enqueuePending(payload: NormalizedComposerInsertPayload, now: number): void {
  pruneExpired(now)
  const existing = pendingByConversation.get(payload.conversationId) ?? []
  const next = [...existing, { payload, expiresAt: now + PENDING_TTL_MS }].slice(-MAX_PENDING_PER_CONVERSATION)
  pendingByConversation.delete(payload.conversationId)
  pendingByConversation.set(payload.conversationId, next)
  while (pendingByConversation.size > MAX_PENDING_CONVERSATIONS) {
    const oldestKey = pendingByConversation.keys().next().value
    if (oldestKey === undefined) break
    pendingByConversation.delete(oldestKey)
  }
}

/**
 * Deliver references, attachments, or text to a live visible, non-inert Composer
 * (or queue for its imminent mount/wake/uncollapse). Returns true when delivered
 * synchronously, false when queued.
 */
export function dispatchComposerInsert(raw: ComposerInsertPayload): boolean {
  const payload = normalizeInsertPayload(raw)
  if (payload === null) return false
  const target = findMatchingTarget(payload)
  if (target !== undefined) {
    target.apply(payload)
    return true
  }
  enqueuePending(payload, Date.now())
  // If a matching mounted target is currently inert/hidden (e.g. caller just invoked
  // `openTarget` to uncollapse/reveal its panel), re-check once on the next frame.
  for (const registered of targets) {
    if (registered.conversationId === payload.conversationId) {
      scheduleNextFrameFlush()
      break
    }
  }
  return false
}

/** Flush queued inserts for any currently active, visible registered targets. */
export function flushPendingComposerInserts(
  conversationId?: number,
  panel?: 'primary' | 'split',
): number {
  let delivered = 0
  for (const target of targets) {
    if (conversationId !== undefined && target.conversationId !== conversationId) continue
    if (panel !== undefined && target.panel !== panel) continue
    if (!target.isActive()) continue
    const pending = consumePendingComposerInserts(target.conversationId, target.panel)
    for (const payload of pending) {
      target.apply(payload)
      delivered += 1
    }
  }
  return delivered
}

/** Consume any pending queued inserts matching `conversationId` and optional `panel`. */
export function consumePendingComposerInserts(
  conversationId: number,
  panel?: 'primary' | 'split',
): NormalizedComposerInsertPayload[] {
  const now = Date.now()
  pruneExpired(now)
  const queue = pendingByConversation.get(conversationId)
  if (queue === undefined || queue.length === 0) return []
  const matched: NormalizedComposerInsertPayload[] = []
  const remaining: PendingEntry[] = []
  for (const entry of queue) {
    if (panel !== undefined && entry.payload.panel !== undefined && entry.payload.panel !== panel) {
      remaining.push(entry)
    } else {
      matched.push(entry.payload)
    }
  }
  if (remaining.length === 0) pendingByConversation.delete(conversationId)
  else pendingByConversation.set(conversationId, remaining)
  return matched
}

/** Register an active Composer target and immediately flush any pending inserts for it. */
export function registerComposerInsertTarget(target: ComposerInsertTarget): () => void {
  targets.add(target)
  if (target.isActive()) {
    const pending = consumePendingComposerInserts(target.conversationId, target.panel)
    for (const payload of pending) {
      target.apply(payload)
    }
  }
  return () => {
    targets.delete(target)
  }
}

/** Clear pending insert payloads (used on conversation deletion, logout, and tests). */
export function clearPendingComposerInserts(conversationId?: number): void {
  if (conversationId === undefined) {
    pendingByConversation.clear()
    cancelScheduledFlush()
  } else {
    pendingByConversation.delete(conversationId)
    if (pendingByConversation.size === 0) cancelScheduledFlush()
  }
}
