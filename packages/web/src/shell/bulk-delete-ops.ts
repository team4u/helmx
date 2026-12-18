import type {
  PublicArtifactMetadata,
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

export interface BulkDeleteOutcome {
  attempted: number
  deleted: number
  failed: number
  firstError?: string
}

export type BulkDeleteNotice = {
  type: 'notification'
  level: 'info' | 'warning' | 'error'
  title: string
  body: string
}

export function computeDeletionImpact(
  targetIds: readonly number[],
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'status' | 'pendingAskCount'>>,
  pendingAsks?: ReadonlyArray<Pick<AskSpec, 'conversationId' | 'status'>>,
  artifactsByConv?: Readonly<Record<number, ReadonlyArray<PublicArtifactMetadata>>>,
): DeletionImpactSummary {
  const targetSet = new Set(targetIds)
  const convById = new Map(conversations.map((c) => [c.id, c]))
  const childrenByParent = new Map<number, number[]>()
  for (const c of conversations) {
    if (c.parentConversationId !== undefined) {
      const list = childrenByParent.get(c.parentConversationId)
      if (list) list.push(c.id)
      else childrenByParent.set(c.parentConversationId, [c.id])
    }
  }
  const askCountByConv = new Map<number, number>()
  for (const a of pendingAsks ?? []) {
    if (a.status === 'pending') askCountByConv.set(a.conversationId, (askCountByConv.get(a.conversationId) ?? 0) + 1)
  }

  const visited = new Set<number>()
  const queue = [...targetSet]
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i]!
    if (visited.has(id)) continue
    visited.add(id)
    for (const childId of childrenByParent.get(id) ?? []) if (!visited.has(childId)) queue.push(childId)
  }

  let descendantCount = 0
  let activeRunCount = 0
  let pendingAskCount = 0
  let knownArtifactCount = 0
  for (const id of visited) {
    if (!targetSet.has(id)) descendantCount += 1
    const c = convById.get(id)
    if (c?.status === 'working') activeRunCount += 1
    pendingAskCount += Math.max(c?.pendingAskCount ?? 0, askCountByConv.get(id) ?? 0)
    knownArtifactCount += artifactsByConv?.[id]?.length ?? 0
  }
  return {
    targetCount: targetSet.size,
    descendantCount,
    totalConversationCount: visited.size,
    activeRunCount,
    pendingAskCount,
    knownArtifactCount,
  }
}

export async function bulkDeleteConversations(ids: readonly number[]): Promise<BulkDeleteOutcome> {
  const res: ConversationBulkDeleteResponse = await coreRpc.call('conversations.bulk_delete', { ids: [...ids] })
  const first = res.failures[0]
  return {
    attempted: ids.length,
    deleted: res.deleted.length,
    failed: res.failures.length,
    firstError: first !== undefined ? `${first.code}: ${first.message}` : undefined,
  }
}

export function bulkDeleteNotice(outcome: BulkDeleteOutcome, t: WebMessageTranslator): BulkDeleteNotice {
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
