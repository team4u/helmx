import {
  runConversationBulkDelete,
  type PublicArtifactMetadata,
  type AskSpec,
  type ConversationSummary,
} from '@helmx/protocol/browser'
import { conversationSubtreeIds } from './conversation-status-model.js'
import { coreRpc } from '../lib/api.js'
import { batchResultNotice } from '../lib/batch-result-notice.js'
import { errorText } from '../lib/error-text.js'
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
  interruption?: { unknown: number; skipped: number; error?: string }
}

export function computeDeletionImpact(
  targetIds: readonly number[],
  conversations: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId' | 'status' | 'pendingAskCount'>>,
  pendingAsks?: ReadonlyArray<Pick<AskSpec, 'conversationId' | 'status'>>,
  artifactsByConv?: Readonly<Record<number, ReadonlyArray<PublicArtifactMetadata>>>,
): DeletionImpactSummary {
  const targetSet = new Set(targetIds)
  const convById = new Map(conversations.map((c) => [c.id, c]))
  const askCountByConv = new Map<number, number>()
  for (const a of pendingAsks ?? []) {
    if (a.status === 'pending') askCountByConv.set(a.conversationId, (askCountByConv.get(a.conversationId) ?? 0) + 1)
  }

  const visited = conversationSubtreeIds(conversations, targetSet)
  let activeRunCount = 0
  let pendingAskCount = 0
  let knownArtifactCount = 0
  for (const id of visited) {
    const c = convById.get(id)
    if (c?.status === 'working') activeRunCount += 1
    pendingAskCount += Math.max(c?.pendingAskCount ?? 0, askCountByConv.get(id) ?? 0)
    knownArtifactCount += artifactsByConv?.[id]?.length ?? 0
  }
  return {
    targetCount: targetSet.size,
    descendantCount: visited.size - targetSet.size,
    totalConversationCount: visited.size,
    activeRunCount,
    pendingAskCount,
    knownArtifactCount,
  }
}

export async function bulkDeleteConversations(
  ids: readonly number[], expectedArchived?: boolean, canSend?: () => boolean, checkScope?: (ids: readonly number[]) => string | undefined,
  subtreeRevisions?: ReadonlyMap<number, string>, expectedScope?: string,
): Promise<BulkDeleteOutcome> {
  let scopeError: string | undefined
  const { deleted, failures, interruption } = await runConversationBulkDelete(ids,
    batch => coreRpc.call('conversations.bulk_delete', { ids: batch, expectedArchived, expectedScope,
      expectedSubtrees: subtreeRevisions && batch.map(id => ({ id, revision: subtreeRevisions.get(id)! })),
    }), batch => {
      if (canSend && !canSend()) return false
      scopeError = checkScope?.(batch)
      return !scopeError
    })
  const first = failures[0]
  const unknown = interruption?.unknownIds.length ?? 0
  return {
    attempted: deleted.length + failures.length + unknown,
    deleted: deleted.length,
    failed: failures.length,
    firstError: first !== undefined ? `${first.code}: ${first.message}` : undefined,
    ...(interruption && { interruption: {
      unknown, skipped: interruption.skippedIds.length,
      error: unknown ? errorText(interruption.cause) : scopeError,
    } }),
  }
}

export function bulkDeleteNotice(outcome: BulkDeleteOutcome, t: WebMessageTranslator): ReturnType<typeof batchResultNotice> {
  if (outcome.interruption) {
    const { unknown, skipped, error } = outcome.interruption
    return {
      type: 'notification',
      level: outcome.deleted > 0 ? 'warning' : 'error',
      title: t('shell.batch.bulkDeleteError'),
      body: [
        t('shell.batch.resultPartial', { fulfilled: outcome.deleted, rejected: outcome.failed }),
        unknown > 0 && t('shell.batch.deleteUnknown', { count: unknown }),
        skipped > 0 && t('shell.batch.deleteUnsent', { count: skipped }),
        outcome.firstError,
        error ?? t('shell.connection.cannotConnect'),
      ].filter(Boolean).join('\n'),
    }
  }
  return batchResultNotice(t, { fulfilled: outcome.deleted, rejected: outcome.failed, firstError: outcome.firstError }, {
    success: t('shell.batch.bulkDeleteCompleted', { count: outcome.deleted }),
    partial: t('shell.batch.bulkDeletePartial'),
    failure: t('shell.batch.bulkDeleteFailed'),
  })
}
