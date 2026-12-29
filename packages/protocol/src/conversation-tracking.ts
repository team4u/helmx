import type { ConversationSummary } from './conversation.js'
import { parseCanonicalId } from './navigation-target.js'
import { isConversationArchived, type ConversationTracking, type ConversationTrackingDoc, type ConversationTrackingHistory, type DraftScope } from './ui.js'
import { isPlainObject } from './utils.js'

export type TrackedConversationWork = NonNullable<ConversationTrackingDoc['work']>[number]

type Membership = Pick<DraftScope, 'id'> & { archived?: boolean }
export interface ConversationTrackingDirectory {
  pluginId: string
  byConversation: Pick<ReadonlyMap<number, Membership>, 'get' | 'has'>
}
export interface ConversationTrackingScope {
  directory: ConversationTrackingDirectory
  group?: Membership
}
type TrackingTarget = Pick<ConversationSummary, 'id' | 'parentConversationId' | 'tags' | 'hasGroupMembership'>
type SummaryLookup = Pick<ReadonlyMap<number, TrackingTarget>, 'get' | 'has'>

const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const isScope = (value: unknown): value is DraftScope => isPlainObject(value) && text(value.pluginId) && text(value.id)

export const CONVERSATION_TRACKING_LOOKUP_LIMIT = 100

export function readConversationTrackingHistory(doc: Record<string, unknown>): ConversationTrackingHistory | undefined {
  const history = doc.history
  if (!isPlainObject(history) || !text(history.sessionDoc) || !text(history.action) || !text(history.generation) ||
    typeof history.revision !== 'number' || !Number.isSafeInteger(history.revision) || history.revision < 0) return
  return { sessionDoc: history.sessionDoc, action: history.action, generation: history.generation, revision: history.revision }
}

function isWork(row: unknown): row is TrackedConversationWork {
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
    && [row.scope, row.sourceScope, row.targetScope, row.ownerScope].every(scope => scope === undefined || isScope(scope))
    && (!row.scope || !row.sourceScope && !row.targetScope)
    && (!row.ownerScope || positive(row.ownerConversationId))
}

export function* conversationTrackingCandidates(docs: Iterable<unknown>, activityOnly = false): Generator<number> {
  for (const doc of docs) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
    if (!activityOnly) for (const [key, tracking] of Object.entries(doc.byConversation)) {
      if (tracking !== 'open') continue
      const id = parseCanonicalId(key)
      if (id !== undefined) yield id
    }
    if (!Array.isArray(doc.work)) continue
    for (const work of doc.work) {
      if (!isWork(work) || work.phase === 'completed' || work.phase === 'cancelled') continue
      if (activityOnly && !visibleTrackingWork(work, doc.byConversation[work.targetConversationId])) continue
      yield work.targetConversationId
      if (work.ownerConversationId !== undefined) yield work.ownerConversationId
    }
  }
}

function visibleTrackingWork(work: TrackedConversationWork, tracking: unknown) {
  return !work.ask && (work.executionFailed || tracking !== 'resolved' && (work.requiresUser || work.phase === 'review'))
}

export const needsConversationWorkAttention = (work: Pick<TrackedConversationWork, 'requiresUser'>) => work.requiresUser === true

// The tracking document and project directory can arrive independently.
export function* openConversationWork(doc: Record<string, unknown>, directories: readonly ConversationTrackingDirectory[], byId: Pick<SummaryLookup, 'get'>) {
  if (!Array.isArray(doc.work)) return
  function matches(c: TrackingTarget, scope?: DraftScope) {
    if (!scope) return !c.hasGroupMembership && !directories.some(directory => directory.byConversation.has(c.id))
    return directories.some(directory => {
      const group = directory.byConversation.get(c.id)
      return directory.pluginId === scope.pluginId && group?.id === scope.id && !group.archived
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

export function projectConversationTracking({ docs, directories, byId, scope, onWork }: {
  docs: Iterable<unknown>
  directories: readonly ConversationTrackingDirectory[]
  byId?: SummaryLookup
  scope?: ConversationTrackingScope
  onWork?: (id: number, work: TrackedConversationWork, failed: boolean) => void
}) {
  const tracking = new Map<number, ConversationTracking>()
  const attention = new Set<number>()
  const failures = new Set<number>()
  let complete = true
  const available = []
  for (const doc of docs) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) { complete = false; continue }
    if (doc.history !== undefined && !readConversationTrackingHistory(doc)) complete = false
    available.push({ doc, byConversation: doc.byConversation })
    const scopes = isPlainObject(doc.attentionScopes) ? doc.attentionScopes : undefined
    for (const [key, value] of Object.entries(doc.byConversation)) {
      const id = parseCanonicalId(key)
      if (id === undefined) continue
      // A conversation remains open while any provider follows it.
      if (value === 'open' || (value === 'resolved' && !tracking.has(id))) tracking.set(id, value)
      const requests = scopes?.[key]
      if (value !== 'open' || !Array.isArray(requests)) continue
      if (requests.some(request => {
        if (request === null) return !scope?.group
        if (!isScope(request) || (scope && scope.group?.id !== request.id)) return false
        return directories.some(d => (!scope || d === scope.directory) && d.pluginId === request.pluginId && d.byConversation.get(id)?.id === request.id)
      })) attention.add(id)
    }
  }
  if (byId) for (const { doc, byConversation } of available) {
    for (const work of openConversationWork(doc, directories, byId)) {
      const id = work.targetConversationId
      if (!byId.has(id) || !visibleTrackingWork(work, byConversation[id])) continue
      const target = work.scope ?? work.targetScope
      if (scope && (target?.id !== scope.group?.id || (target && target.pluginId !== scope.directory.pluginId))) continue
      if (work.executionFailed || needsConversationWorkAttention(work)) {
        attention.add(id)
        if (work.executionFailed) failures.add(id)
        onWork?.(id, work, failures.has(id))
      } else if (work.phase === 'review' && !attention.has(id)) onWork?.(id, work, false)
    }
  }
  return { tracking, attention, failures, complete }
}

export function projectConversationAttention(
  tree: { root: { id: number }; hasWaiting: boolean; hasError: boolean; bucket: string | null; targetConversationId: number },
  attention: ReadonlySet<number> | undefined,
  failures: ReadonlySet<number> | undefined,
  pendingId: number | undefined,
) {
  const trackedFailure: true | undefined = failures?.has(tree.root.id) ? true : undefined
  if (pendingId === undefined && !trackedFailure &&
      (!(tree.bucket === null || tree.bucket === 'quiet' || tree.bucket === 'unread_done') || !attention?.has(tree.root.id))) return
  const trackedAttention: true | undefined = pendingId === tree.root.id || pendingId === undefined && !trackedFailure ? true : undefined
  return {
    bucket: 'needs_attention' as const,
    hasError: tree.hasError || !!trackedFailure,
    hasWaiting: tree.hasWaiting || pendingId !== undefined,
    targetConversationId: pendingId ?? tree.targetConversationId,
    trackedAttention,
    trackedFailure,
  }
}
