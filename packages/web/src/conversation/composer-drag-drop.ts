/**
 * Drag-and-drop DataTransfer MIME contracts, strict boundary parsers, and
 * artifact lineage authorization helpers shared by Composer, StandbyComposer,
 * and Workbench/Preview draggable items.
 *
 * Exports only pure functions and TS types (Fast Refresh safe, SSR safe).
 */
import {
  parseNavigationTarget,
  type ArtifactMetadata,
  type ContextReference,
  type ConversationSummary,
} from '@helmx/protocol/browser'
import type { PendingAttachment } from './composer-model.js'
import { normalizeContextReference } from './context-references.js'

export const HELMX_CONTEXT_REF_MIME = 'application/x-helmx-context-ref' as const
export const HELMX_ARTIFACT_DRAG_MIME = 'application/x-helmx-artifact-ref' as const
export const HELMX_MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const MAX_LINEAGE_HOPS = 32

export interface DroppedArtifactDescriptor {
  readonly artifactId: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly conversationId?: number
}

export interface ParsedComposerDrop {
  readonly files: File[]
  readonly references: ContextReference[]
  readonly artifacts: DroppedArtifactDescriptor[]
  readonly rejectedArtifactCount: number
}

function readSafeString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  if (CONTROL_CHAR_RE.test(value)) return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxLength) return null
  return trimmed
}

/**
 * Strict artifact identifier check aligned with `@helmx/protocol` `parseNavigationTarget`:
 * rejects path separators, traversal (`..`), query/fragment delimiters, whitespace, and control chars.
 */
export function isValidArtifactId(artifactId: string): boolean {
  if (artifactId === '' || artifactId.includes('..')) return false
  const parsed = parseNavigationTarget(`artifact:${artifactId}`)
  return parsed !== null && parsed.kind === 'artifact' && parsed.artifactId === artifactId
}

/** Validate and normalize an untrusted artifact drag/bridge payload at the UI boundary. */
export function normalizeDroppedArtifact(raw: unknown): DroppedArtifactDescriptor | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const artifactId = readSafeString(obj['artifactId'] ?? obj['id'], 128)
  if (artifactId === null || !isValidArtifactId(artifactId)) return null

  const name = readSafeString(obj['name'], 512)
  if (name === null) return null

  const rawMime = obj['mimeType']
  const mimeType =
    rawMime === undefined
      ? 'application/octet-stream'
      : readSafeString(rawMime, 256)
  if (mimeType === null) return null

  const rawSize = obj['size']
  if (typeof rawSize !== 'number' || !Number.isFinite(rawSize) || rawSize < 0) return null
  const size = Math.trunc(rawSize)
  if (size > HELMX_MAX_ATTACHMENT_BYTES) return null

  const rawConvId = obj['conversationId'] ?? obj['sourceConversationId']
  let conversationId: number | undefined
  if (rawConvId !== undefined) {
    if (typeof rawConvId !== 'number' || !Number.isSafeInteger(rawConvId) || rawConvId <= 0) {
      return null
    }
    conversationId = rawConvId
  }

  return {
    artifactId,
    name,
    mimeType,
    size,
    ...(conversationId !== undefined ? { conversationId } : {}),
  }
}

function parseJsonItems(raw: string): unknown[] {
  if (raw.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

function dataTransferHasType(dt: Partial<Pick<DataTransfer, 'types'>>, targetType: string): boolean {
  const types = dt.types as unknown
  if (Array.isArray(types)) return types.includes(targetType)
  if (types !== null && typeof types === 'object' && typeof (types as DOMStringList).contains === 'function') {
    return (types as DOMStringList).contains(targetType)
  }
  return Array.from(dt.types ?? []).includes(targetType)
}

/**
 * Returns true when `DataTransfer` advertises supported composer drop types:
 * native files, structured `ContextReference` items, or Helmx artifacts.
 * Plain text drags (`text/plain`) are intentionally NOT intercepted so native
 * textarea text drop stays intact.
 */
export function dataTransferHasSupportedComposerDrop(
  dt: Partial<Pick<DataTransfer, 'types' | 'files'>> | null | undefined,
): boolean {
  if (dt == null) return false
  return (
    (dt.files?.length ?? 0) > 0 ||
    dataTransferHasType(dt, 'Files') ||
    dataTransferHasType(dt, HELMX_CONTEXT_REF_MIME) ||
    dataTransferHasType(dt, HELMX_ARTIFACT_DRAG_MIME)
  )
}

/** Extract and validate dropped files, structured references, and artifact descriptors. */
export function parseComposerDrop(
  dt: Pick<DataTransfer, 'files' | 'getData' | 'types'> | null | undefined,
): ParsedComposerDrop {
  if (dt == null) {
    return { files: [], references: [], artifacts: [], rejectedArtifactCount: 0 }
  }
  const files = Array.from(dt.files ?? [])

  const references: ContextReference[] = []
  if (dataTransferHasType(dt, HELMX_CONTEXT_REF_MIME) && typeof dt.getData === 'function') {
    for (const item of parseJsonItems(dt.getData(HELMX_CONTEXT_REF_MIME))) {
      const normalized = normalizeContextReference(item)
      if (normalized !== null) references.push(normalized)
    }
  }

  const artifacts: DroppedArtifactDescriptor[] = []
  const seenArtifactIds = new Set<string>()
  let rejectedArtifactCount = 0
  if (dataTransferHasType(dt, HELMX_ARTIFACT_DRAG_MIME) && typeof dt.getData === 'function') {
    for (const item of parseJsonItems(dt.getData(HELMX_ARTIFACT_DRAG_MIME))) {
      const normalized = normalizeDroppedArtifact(item)
      if (normalized !== null) {
        if (!seenArtifactIds.has(normalized.artifactId)) {
          seenArtifactIds.add(normalized.artifactId)
          artifacts.push(normalized)
        }
      } else {
        rejectedArtifactCount += 1
      }
    }
  }

  return { files, references, artifacts, rejectedArtifactCount }
}

/**
 * Frontend mirror of kernel `ConversationAttachments.isAccessibleAncestorOrSelf`:
 * collects `targetConversationId` plus all ancestor IDs via `parentConversationId`
 * and `forkedFrom.conversationId` up to 32 hops (cycle-safe).
 */
export function collectAuthorizedArtifactLineageIds(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  targetConversationId: number,
): number[] {
  if (!Number.isSafeInteger(targetConversationId) || targetConversationId <= 0) return []

  const byId = new Map<number, Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>()
  for (const conv of conversations) byId.set(conv.id, conv)

  const ordered: number[] = [targetConversationId]
  const visited = new Set<number>([targetConversationId])
  const queue: Array<{ id: number; depth: number }> = [{ id: targetConversationId, depth: 0 }]
  for (let i = 0; i < queue.length; i += 1) {
    const { id, depth } = queue[i]!
    if (depth >= MAX_LINEAGE_HOPS) continue
    const summary = byId.get(id)
    if (summary === undefined) continue
    for (const next of [summary.parentConversationId, summary.forkedFrom?.conversationId]) {
      if (next === undefined || visited.has(next) || !byId.has(next)) continue
      visited.add(next)
      ordered.push(next)
      queue.push({ id: next, depth: depth + 1 })
    }
  }
  return ordered
}

export function isArtifactLineageAuthorized(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  targetConversationId: number,
  sourceConversationId: number,
): boolean {
  if (!Number.isSafeInteger(targetConversationId) || targetConversationId <= 0) return false
  if (!Number.isSafeInteger(sourceConversationId) || sourceConversationId <= 0) return false
  if (targetConversationId === sourceConversationId) return true
  return collectAuthorizedArtifactLineageIds(conversations, targetConversationId).includes(sourceConversationId)
}

export interface ArtifactMetadataLookup {
  readonly getCachedArtifacts?: (conversationId: number) => ReadonlyArray<ArtifactMetadata> | undefined
  readonly fetchConversationArtifacts: (conversationId: number) => Promise<ReadonlyArray<ArtifactMetadata> | undefined>
}

export type VerifiedArtifactResult =
  | { readonly ok: true; readonly attachment: PendingAttachment }
  | { readonly ok: false; readonly reason: 'untrusted_source' | 'cross_conversation' | 'oversized' }

/**
 * Authorize a dropped/bridged artifact against real server/store `ArtifactMetadata`:
 * never trusts claimed `conversationId`, `size`, `name`, or `mimeType` from DataTransfer JSON.
 */
export async function resolveVerifiedAuthorizedArtifact(
  targetConversationId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  dropped: Pick<DroppedArtifactDescriptor, 'artifactId' | 'conversationId'>,
  lookup: ArtifactMetadataLookup,
): Promise<VerifiedArtifactResult> {
  if (!isValidArtifactId(dropped.artifactId) || dropped.conversationId === undefined) {
    return { ok: false, reason: 'untrusted_source' }
  }
  const allowedIds = collectAuthorizedArtifactLineageIds(conversations, targetConversationId)
  if (!allowedIds.includes(dropped.conversationId)) {
    return { ok: false, reason: 'cross_conversation' }
  }

  const orderedSearchIds = [
    dropped.conversationId,
    ...allowedIds.filter((cid) => cid !== dropped.conversationId),
  ]

  for (const cid of orderedSearchIds) {
    const cached = lookup.getCachedArtifacts?.(cid)
    let list = cached
    let match = list?.find((item) => item.id === dropped.artifactId)
    if (match === undefined && cached === undefined) {
      list = await lookup.fetchConversationArtifacts(cid)
      match = list?.find((item) => item.id === dropped.artifactId)
    } else if (match === undefined && cid === dropped.conversationId) {
      // Refresh once in case an artifact was just generated in the claimed source conversation.
      list = await lookup.fetchConversationArtifacts(cid)
      match = list?.find((item) => item.id === dropped.artifactId)
    }
    if (match === undefined) continue
    if (match.conversationId !== cid) continue
    const verifiedName = readSafeString(match.name, 512)
    if (verifiedName === null) {
      return { ok: false, reason: 'untrusted_source' }
    }
    if (!Number.isFinite(match.size) || match.size < 0 || match.size > HELMX_MAX_ATTACHMENT_BYTES) {
      return { ok: false, reason: 'oversized' }
    }
    const verifiedMime = readSafeString(match.mimeType, 256) ?? 'application/octet-stream'
    return {
      ok: true,
      attachment: {
        artifactId: match.id,
        name: verifiedName,
        mimeType: verifiedMime,
        size: Math.trunc(match.size),
      },
    }
  }

  return { ok: false, reason: 'cross_conversation' }
}
