import type { ConversationSummary } from './conversation.js'
import { parseCanonicalId } from './navigation-target.js'
import type { ConversationTracking, ConversationTrackingHistory, DraftScope } from './ui.js'
import { isPlainObject } from './utils.js'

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

const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const isScope = (value: unknown): value is DraftScope => isPlainObject(value) && text(value.pluginId) && text(value.id)

export const CONVERSATION_TRACKING_LOOKUP_LIMIT = 100

export function readConversationTrackingHistory(doc: Record<string, unknown>): ConversationTrackingHistory | undefined {
  const history = doc.history
  if (!isPlainObject(history) || !text(history.sessionDoc) || !text(history.action) || !text(history.generation) ||
    typeof history.revision !== 'number' || !Number.isSafeInteger(history.revision) || history.revision < 0) return
  return { sessionDoc: history.sessionDoc, action: history.action, generation: history.generation, revision: history.revision }
}

export function* conversationTrackingCandidates(docs: Iterable<unknown>): Generator<number> {
  for (const doc of docs) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
    for (const [key, tracking] of Object.entries(doc.byConversation)) {
      if (tracking !== 'open') continue
      const id = parseCanonicalId(key)
      if (id !== undefined) yield id
    }
    if (isPlainObject(doc.attentionScopes)) for (const key of Object.keys(doc.attentionScopes)) {
      const id = parseCanonicalId(key)
      if (id !== undefined) yield id
    }
  }
}

export function projectConversationTracking({ docs, directories, scope }: {
  docs: Iterable<unknown>
  directories: readonly ConversationTrackingDirectory[]
  byId?: SummaryLookup
  scope?: ConversationTrackingScope
}) {
  const tracking = new Map<number, ConversationTracking>()
  const attention = new Set<number>()
  const failures = new Set<number>()
  let complete = true
  for (const doc of docs) {
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) { complete = false; continue }
    if (doc.history !== undefined && !readConversationTrackingHistory(doc)) complete = false
    for (const [key, value] of Object.entries(doc.byConversation)) {
      const id = parseCanonicalId(key)
      if (id === undefined) continue
      // A conversation remains open while any provider follows it.
      if (value === 'open' || (value === 'resolved' && !tracking.has(id))) tracking.set(id, value)
    }
    if (isPlainObject(doc.attentionScopes)) for (const [key, requests] of Object.entries(doc.attentionScopes)) {
      const id = parseCanonicalId(key)
      if (id === undefined || !Array.isArray(requests)) continue
      if (requests.some(request => {
        if (request === null) return !scope?.group
        if (!isScope(request) || (scope && scope.group?.id !== request.id)) return false
        return directories.some(d => (!scope || d === scope.directory) && d.pluginId === request.pluginId && d.byConversation.get(id)?.id === request.id)
      })) attention.add(id)
    }
  }
  return { tracking, attention, failures, complete }
}

export function projectConversationAttention(
  tree: { root: { id: number }; hasWaiting: boolean; hasError: boolean; targetConversationId: number },
  attention: ReadonlySet<number> | undefined,
  failures: ReadonlySet<number> | undefined,
  pendingId: number | undefined,
) {
  const trackedFailure: true | undefined = failures?.has(tree.root.id) ? true : undefined
  if (pendingId === undefined && !trackedFailure && !attention?.has(tree.root.id)) return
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
