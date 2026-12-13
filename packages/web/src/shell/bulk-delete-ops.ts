/**
 * Human-initiated bulk conversation delete (pure logic + the single
 * `POST /api/conversations/bulk-delete` channel, zero React):
 *
 * - One request for the whole selection: the server deduplicates, cascades
 *   derived child conversations, and reports per-item failures
 *   (`conversation_managed_by_plugin` etc.) in `failures` — partial failures
 *   never mask successes and are never silently swallowed;
 * - The list/UI updates purely via the existing per-conversation
 *   `conversation.deleted` SSE events (single source of truth; the Provider
 *   conditionally falls back by current targets), so this helper performs no
 *   navigation;
 * - Callers pass the id snapshot taken at confirmation time; an id deleted by
 *   another surface in between simply reports `not_found` in `failures`.
 */
import type {
  ArtifactMetadata,
  AskSpec,
  ConversationBulkDeleteResponse,
  ConversationSummary,
} from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'

export interface DeletionImpactSummary {
  targetCount: number
  descendantCount: number
  totalConversationCount: number
  activeRunCount: number
  pendingAskCount: number
  knownArtifactCount: number
}

/**
 * Pure deletion-impact computation mirroring the kernel's `collectDeletionSubtree`:
 * counts derived `parentConversationId` descendants, active runs (`working`),
 * pending asks, and known artifacts across the deduplicated subtree.
 */
export function computeDeletionImpact(
  targetIds: readonly number[],
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'status' | 'pendingAskCount'>>,
  pendingAsks?: ReadonlyArray<Pick<AskSpec, 'conversationId' | 'status'>>,
  artifactsByConv?: Readonly<Record<number, ReadonlyArray<ArtifactMetadata>>>,
): DeletionImpactSummary {
  const uniqueTargets: number[] = []
  const targetSet = new Set<number>()
  for (const id of targetIds) {
    if (!targetSet.has(id)) {
      targetSet.add(id)
      uniqueTargets.push(id)
    }
  }
  const convById = new Map<number, (typeof conversations)[number]>()
  const childrenByParent = new Map<number, number[]>()
  for (const conv of conversations) {
    convById.set(conv.id, conv)
    if (conv.parentConversationId !== undefined) {
      const list = childrenByParent.get(conv.parentConversationId)
      if (list === undefined) childrenByParent.set(conv.parentConversationId, [conv.id])
      else list.push(conv.id)
    }
  }
  const pendingAskCountByConv = new Map<number, number>()
  if (pendingAsks !== undefined) {
    for (const ask of pendingAsks) {
      if (ask.status === 'pending') {
        pendingAskCountByConv.set(ask.conversationId, (pendingAskCountByConv.get(ask.conversationId) ?? 0) + 1)
      }
    }
  }

  const visited = new Set<number>()
  const queue = [...uniqueTargets]
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!
    if (visited.has(id)) continue
    visited.add(id)
    for (const childId of childrenByParent.get(id) ?? []) {
      if (!visited.has(childId)) queue.push(childId)
    }
  }

  let descendantCount = 0
  let activeRunCount = 0
  let pendingAskCount = 0
  let knownArtifactCount = 0
  for (const id of visited) {
    if (!targetSet.has(id)) descendantCount += 1
    const conv = convById.get(id)
    if (conv?.status === 'working') activeRunCount += 1
    const summaryAsks = conv?.pendingAskCount ?? 0
    const listAsks = pendingAskCountByConv.get(id) ?? 0
    pendingAskCount += Math.max(summaryAsks, listAsks)
    knownArtifactCount += artifactsByConv?.[id]?.length ?? 0
  }

  return {
    targetCount: uniqueTargets.length,
    descendantCount,
    totalConversationCount: visited.size,
    activeRunCount,
    pendingAskCount,
    knownArtifactCount,
  }
}

/** Bulk delete outcome: per-item counts + the first error summary (for notice copy). */
export interface BulkDeleteOutcome {
  attempted: number
  deleted: number
  failed: number
  firstError?: string
}

/** Bulk delete via the single bulk endpoint; transport-level failures propagate for the caller to notice. */
export async function bulkDeleteConversations(ids: readonly number[]): Promise<BulkDeleteOutcome> {
  const response: ConversationBulkDeleteResponse = await coreRpc.call('conversations.bulk_delete', { ids: [...ids] })
  const first = response.failures[0]
  return {
    attempted: ids.length,
    deleted: response.deleted.length,
    failed: response.failures.length,
    firstError: first !== undefined ? `${first.code}: ${first.message}` : undefined,
  }
}

export type BulkDeleteNotice = {
  type: 'notification'
  level: 'info' | 'warning' | 'error'
  title: string
  body: string
}

/** Bulk delete outcome → notice (success / partial / total failure, with the first error summary). */
export function bulkDeleteNotice(
  outcome: BulkDeleteOutcome,
  t: WebMessageTranslator,
): BulkDeleteNotice {
  if (outcome.failed === 0) {
    return {
      type: 'notification',
      level: 'info',
      title: t('shell.batch.bulkDeleteCompleted'),
      body: t('shell.batch.bulkDeleteCompletedBody', { count: outcome.deleted }),
    }
  }
  const suffix = outcome.firstError !== undefined ? ` (${outcome.firstError})` : ''
  if (outcome.deleted === 0) {
    return {
      type: 'notification',
      level: 'error',
      title: t('shell.batch.bulkDeleteFailed'),
      body: t('shell.batch.bulkDeleteFailedBody', { count: outcome.failed }) + suffix,
    }
  }
  return {
    type: 'notification',
    level: 'warning',
    title: t('shell.batch.bulkDeletePartial'),
    body: t('shell.batch.bulkDeletePartialBody', { fulfilled: outcome.deleted, rejected: outcome.failed }) + suffix,
  }
}
