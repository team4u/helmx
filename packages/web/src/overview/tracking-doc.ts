import { isConversationArchived, isPlainObject, type ConversationSummary, type ConversationTrackingDoc, type DraftScope } from '@helmx/protocol/browser'
import { isIndependent, type ConversationDirectory } from './conversation-groups.js'

export type Work = NonNullable<ConversationTrackingDoc['work']>[number]
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const text = (value: unknown) => typeof value === 'string' && !!value.trim()
function isWork(row: unknown): row is Work {
  if (!isPlainObject(row)) return false
  const { ask } = row
  return text(row.workId) && positive(row.sourceConversationId) && positive(row.targetConversationId)
    && (row.ownerConversationId === undefined || positive(row.ownerConversationId))
    && (row.submissionId === undefined || positive(row.submissionId))
    && (row.resultEntryId === undefined || positive(row.resultEntryId))
    && (row.executionFailed === undefined || row.executionFailed === true)
    && (row.requiresUser === undefined || row.requiresUser === true)
    && (row.summary === undefined || text(row.summary))
    && text(row.title) && text(row.phase) && Number.isSafeInteger(row.updatedAt) && Number(row.updatedAt) >= 0
    && (ask === undefined || isPlainObject(ask) && positive(ask.conversationId) && text(ask.askId))
    && [row.scope, row.sourceScope, row.targetScope, row.ownerScope].every(scope =>
      scope === undefined || isPlainObject(scope) && text(scope.pluginId) && text(scope.id))
    && (!row.scope || !row.sourceScope && !row.targetScope)
    && (!row.ownerScope || positive(row.ownerConversationId))
}

export const needsWorkAttention = (work: Pick<Work, 'requiresUser'>) => work.requiresUser === true

// The tracking document and project directory arrive independently over SSE.
export function* openWork(doc: Record<string, unknown>, directories: readonly ConversationDirectory[], byId: Pick<ReadonlyMap<number, ConversationSummary>, 'get'>) {
  if (!Array.isArray(doc.work)) return
  function matches(c: ConversationSummary, scope?: DraftScope) {
    if (!scope) return !c.hasGroupMembership && isIndependent(directories, c.id)
    return directories.some(d => {
      const group = d.byConversation.get(c.id)
      return d.pluginId === scope.pluginId && group?.id === scope.id && !group.archived
    })
  }
  for (const work of doc.work) {
    if (!isWork(work) || work.phase === 'completed' || work.phase === 'cancelled') continue
    if (work.ownerConversationId !== undefined) {
      const owner = byId.get(work.ownerConversationId)
      if (!owner || owner.parentConversationId !== undefined || isConversationArchived(owner) || !matches(owner, work.ownerScope)) continue
    }
    const target = byId.get(work.targetConversationId)
    if (target && (target.parentConversationId !== undefined || !matches(target, work.scope ?? work.targetScope))) continue
    yield work
  }
}
