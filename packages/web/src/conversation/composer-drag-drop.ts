/** Drag-and-drop DataTransfer MIME contracts, parsers, and artifact lineage authorization. */
import { parseNavigationTarget, type ArtifactMetadata, type ContextReference, type ConversationSummary, type PublicArtifactMetadata } from '@helmx/protocol/browser'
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

function readSafeString(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string' || CONTROL_CHAR_RE.test(v)) return null
  const s = v.trim()
  return s !== '' && s.length <= maxLen ? s : null
}

export function isValidArtifactId(artifactId: string): boolean {
  if (!artifactId || artifactId.includes('..')) return false
  const parsed = parseNavigationTarget(`artifact:${artifactId}`)
  return parsed !== null && parsed.kind === 'artifact' && parsed.artifactId === artifactId
}

export function normalizeDroppedArtifact(raw: unknown): DroppedArtifactDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const artifactId = readSafeString(obj['artifactId'] ?? obj['id'], 128)
  const name = readSafeString(obj['name'], 512)
  const mimeType = obj['mimeType'] === undefined ? 'application/octet-stream' : readSafeString(obj['mimeType'], 256)
  const rawSize = obj['size']
  if (!artifactId || !isValidArtifactId(artifactId) || !name || !mimeType || typeof rawSize !== 'number' || !Number.isFinite(rawSize) || rawSize < 0) return null
  const size = Math.trunc(rawSize)
  if (size > HELMX_MAX_ATTACHMENT_BYTES) return null
  const rawConvId = obj['conversationId'] ?? obj['sourceConversationId']
  let conversationId: number | undefined
  if (rawConvId !== undefined) {
    if (typeof rawConvId !== 'number' || !Number.isSafeInteger(rawConvId) || rawConvId <= 0) return null
    conversationId = rawConvId
  }
  return { artifactId, name, mimeType, size, ...(conversationId !== undefined ? { conversationId } : {}) }
}

const parseJsonItems = (raw: string): unknown[] => {
  if (raw.trim() === '') return []
  try { const p: unknown = JSON.parse(raw); return Array.isArray(p) ? p : [p] } catch { return [] }
}

const hasDtType = (dt: Partial<Pick<DataTransfer, 'types'>>, target: string): boolean => {
  const types = dt.types as unknown
  if (Array.isArray(types)) return types.includes(target)
  if (types && typeof types === 'object' && typeof (types as DOMStringList).contains === 'function') return (types as DOMStringList).contains(target)
  return Array.from(dt.types ?? []).includes(target)
}

export const dataTransferHasSupportedComposerDrop = (dt: Partial<Pick<DataTransfer, 'types' | 'files'>> | null | undefined): boolean =>
  dt != null && ((dt.files?.length ?? 0) > 0 || hasDtType(dt, 'Files') || hasDtType(dt, HELMX_CONTEXT_REF_MIME) || hasDtType(dt, HELMX_ARTIFACT_DRAG_MIME))

export function parseComposerDrop(dt: Pick<DataTransfer, 'files' | 'getData' | 'types'> | null | undefined): ParsedComposerDrop {
  if (dt == null) return { files: [], references: [], artifacts: [], rejectedArtifactCount: 0 }
  const files = Array.from(dt.files ?? [])
  const references =
    hasDtType(dt, HELMX_CONTEXT_REF_MIME) && typeof dt.getData === 'function'
      ? parseJsonItems(dt.getData(HELMX_CONTEXT_REF_MIME)).map(normalizeContextReference).filter((r): r is ContextReference => r !== null)
      : []
  const artifacts: DroppedArtifactDescriptor[] = []
  const seen = new Set<string>()
  let rejectedArtifactCount = 0
  if (hasDtType(dt, HELMX_ARTIFACT_DRAG_MIME) && typeof dt.getData === 'function') {
    for (const item of parseJsonItems(dt.getData(HELMX_ARTIFACT_DRAG_MIME))) {
      const norm = normalizeDroppedArtifact(item)
      if (!norm) rejectedArtifactCount += 1
      else if (!seen.has(norm.artifactId)) { seen.add(norm.artifactId); artifacts.push(norm) }
    }
  }
  return { files, references, artifacts, rejectedArtifactCount }
}

export function collectAuthorizedArtifactLineageIds(
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  targetConversationId: number,
): number[] {
  if (!Number.isSafeInteger(targetConversationId) || targetConversationId <= 0) return []
  const byId = new Map(conversations.map((c) => [c.id, c] as const))
  const ordered = [targetConversationId]
  const visited = new Set<number>([targetConversationId])
  const queue: Array<{ id: number; depth: number }> = [{ id: targetConversationId, depth: 0 }]
  for (let i = 0; i < queue.length; i += 1) {
    const { id, depth } = queue[i]!
    if (depth >= MAX_LINEAGE_HOPS) continue
    const summary = byId.get(id)
    if (!summary) continue
    for (const next of [summary.parentConversationId, summary.forkedFrom?.conversationId]) {
      if (next === undefined || visited.has(next) || !byId.has(next)) continue
      visited.add(next)
      ordered.push(next)
      queue.push({ id: next, depth: depth + 1 })
    }
  }
  return ordered
}

export const isArtifactLineageAuthorized = (
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  targetId: number,
  sourceId: number,
): boolean =>
  Number.isSafeInteger(targetId) && targetId > 0 && Number.isSafeInteger(sourceId) && sourceId > 0 &&
  (targetId === sourceId || collectAuthorizedArtifactLineageIds(conversations, targetId).includes(sourceId))

export interface ArtifactMetadataLookup {
  readonly getCachedArtifacts?: (conversationId: number) => ReadonlyArray<PublicArtifactMetadata> | undefined
  readonly fetchConversationArtifacts: (conversationId: number) => Promise<ReadonlyArray<PublicArtifactMetadata> | undefined>
}
export type VerifiedArtifactResult =
  | { readonly ok: true; readonly attachment: PendingAttachment }
  | { readonly ok: false; readonly reason: 'untrusted_source' | 'cross_conversation' | 'oversized' }

export async function resolveVerifiedAuthorizedArtifact(
  targetConversationId: number,
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'forkedFrom'>>,
  dropped: Pick<DroppedArtifactDescriptor, 'artifactId' | 'conversationId'>,
  lookup: ArtifactMetadataLookup,
): Promise<VerifiedArtifactResult> {
  if (!isValidArtifactId(dropped.artifactId) || dropped.conversationId === undefined) return { ok: false, reason: 'untrusted_source' }
  const allowedIds = collectAuthorizedArtifactLineageIds(conversations, targetConversationId)
  if (!allowedIds.includes(dropped.conversationId)) return { ok: false, reason: 'cross_conversation' }
  for (const cid of [dropped.conversationId, ...allowedIds.filter((x) => x !== dropped.conversationId)]) {
    const cached = lookup.getCachedArtifacts?.(cid)
    let match = cached?.find((i) => i.id === dropped.artifactId)
    if (!match && (cached === undefined || cid === dropped.conversationId)) {
      match = (await lookup.fetchConversationArtifacts(cid))?.find((i) => i.id === dropped.artifactId)
    }
    if (!match || match.conversationId !== cid) continue
    const verifiedName = readSafeString(match.name, 512)
    if (!verifiedName) return { ok: false, reason: 'untrusted_source' }
    if (!Number.isFinite(match.size) || match.size < 0 || match.size > HELMX_MAX_ATTACHMENT_BYTES) return { ok: false, reason: 'oversized' }
    return {
      ok: true,
      attachment: { artifactId: match.id, name: verifiedName, mimeType: readSafeString(match.mimeType, 256) ?? 'application/octet-stream', size: Math.trunc(match.size) },
    }
  }
  return { ok: false, reason: 'cross_conversation' }
}
