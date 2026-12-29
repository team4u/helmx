import { CONVERSATION_DTO_SCHEMAS } from './conversation-schemas.js'
import { CONVERSATION_TREE_BUCKETS, CONVERSATION_TREE_MAX_ANCESTORS, CONVERSATION_TREE_MAX_LIMIT, CONVERSATION_TREE_MAX_QUERY_LENGTH } from './conversation-tree.js'
import { HELMX_LOCALES } from './locale.js'
import { s, type Infer } from './schema-builder.js'
import { field } from './wire.js'

const bucket = s.enum(CONVERSATION_TREE_BUCKETS)
const POS = field.safePosInt
const COUNT = field.safeNonNegInt
const linkedKey = 'groups:[^/]+/[A-Za-z0-9._-]+'
export const conversationGroupScopeSchema = s.string({ pattern: `^(?:independent|${linkedKey}/.*)$`, maxLength: 8192 })
const groupKey = s.string({ minLength: 1, maxLength: 8192 })
const cursor = s.string({ minLength: 1, maxLength: 256 })

export const conversationTreeQuerySchema = s.object({
  q: s.optional(s.string({ maxLength: CONVERSATION_TREE_MAX_QUERY_LENGTH })),
  source: s.optional(s.enum(['human', 'automated', 'all'] as const)),
  bucket: s.optional(s.enum(['all', ...CONVERSATION_TREE_BUCKETS] as const)),
  profileId: s.optional(field.nonWhitespace),
  nodeId: s.optional(field.nodeId),
  project: s.optional(s.string({ minLength: 1, maxLength: 8192 })),
  scope: s.optional(conversationGroupScopeSchema),
  groupBy: s.optional(s.string({ pattern: `^(?:status|profile|node|project|date|${linkedKey})$`, maxLength: 160 })),
  locale: s.optional(s.enum(HELMX_LOCALES)),
  timeZone: s.optional(s.string({ minLength: 1, maxLength: 64 })),
  viewedConversationIds: s.optional(s.array(POS, { maxItems: 100 })),
  groupsOnly: s.optional(s.boolean({ description: 'Read group and filter counts without projecting any card page.' })),
  selectionOnly: s.optional(s.literal(true, { description: 'Read lightweight selection rows for groupKey. Only direct top-level hits include root.' })),
  includeOptions: s.optional(s.boolean({ description: 'Include filter option catalog pages.' })),
  metadataOffset: s.optional(s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Continue reading the catalog at nextMetadataOffset.' })),
  metadataRevision: s.optional(s.string({ minLength: 1, maxLength: 128, description: 'Catalog revision returned with nextMetadataOffset.' })),
  rootsOnly: s.optional(s.boolean({ description: 'Match only roots and keep their tree activity on each row.' })),
  recentQuiet: s.optional(s.literal(true, { description: 'Return a single updatedAt-ordered page of unpinned quiet human roots in scope, including resolved roots and excluding open follows.' })),
  includeDirectoryMatches: s.optional(s.boolean({ description: 'Match text against linked directory labels, nodes and paths. Defaults to true.' })),
  rowsRevision: s.optional(s.string({ minLength: 1, maxLength: 128, description: 'Require the rows and sort keys to match a previous response.' })),
  groupKey: s.optional(groupKey),
  after: s.optional(cursor),
  before: s.optional(cursor),
  anchorRowId: s.optional(POS),
  limit: s.optional(s.integer({ minimum: 1, maximum: CONVERSATION_TREE_MAX_LIMIT })),
}, { not: { anyOf: [
  { required: ['recentQuiet'], anyOf: [
    { required: ['q'] }, { required: ['bucket'] }, { required: ['source'] }, { required: ['groupBy'] },
    { required: ['groupsOnly'] }, { required: ['groupKey'] }, { required: ['rowsRevision'] },
    { required: ['before'] }, { required: ['after'] }, { required: ['anchorRowId'] },
    { required: ['rootsOnly'], properties: { rootsOnly: { const: false } } },
    { required: ['includeOptions'], properties: { includeOptions: { const: true } } },
  ] },
  { required: ['selectionOnly'], anyOf: [
    { required: ['groupsOnly'] }, { required: ['anchorRowId'] }, { required: ['recentQuiet'] },
  ] },
  { required: ['metadataOffset'], not: { required: ['metadataRevision', 'groupsOnly'], properties: { groupsOnly: { const: true } } } },
  { required: ['metadataRevision'], not: { required: ['metadataOffset'] } },
  { required: ['before', 'after'] },
  { required: ['before', 'anchorRowId'] },
  { required: ['after', 'anchorRowId'] },
  { required: ['groupsOnly'], properties: { groupsOnly: { const: true } }, anyOf: [
    { required: ['groupKey'] }, { required: ['before'] }, { required: ['after'] }, { required: ['anchorRowId'] },
  ] },
  { anyOf: [{ required: ['before'] }, { required: ['after'] }, { required: ['selectionOnly'] }], not: { required: ['groupKey'] } },
] } })

const summary = CONVERSATION_DTO_SCHEMAS.summary.properties
const selectionRoot = {
  id: POS, ownedBy: field.choice(['human', 'helmx'] as const), status: summary.status, parentConversationId: summary.parentConversationId,
  pinned: summary.pinned, unread: summary.unread, quiet: summary.quiet, tags: summary.tags, stateChangeSeq: summary.stateChangeSeq,
}
const cardConversation = s.object({
  ...selectionRoot, title: summary.title, profileId: summary.profileId, nodeId: field.nonEmpty, cwd: summary.cwd,
  model: summary.model, thinkingLevel: summary.thinkingLevel, hasGroupMembership: summary.hasGroupMembership,
  pendingAskCount: summary.pendingAskCount, pendingAskSince: summary.pendingAskSince, completionSeq: summary.completionSeq,
  failureTaskId: summary.failureTaskId, lastEntryId: summary.lastEntryId,
  runStartedAt: summary.runStartedAt, runDurationMs: summary.runDurationMs,
  createdAt: summary.createdAt, updatedAt: summary.updatedAt,
  doing: summary.doing, lastError: summary.lastError, archived: field.bool, compacting: field.bool,
})
const hit = { rowId: POS, bucket, subtreeRevision: field.optNonEmpty, descendantCount: COUNT }
const row = s.object({
  ...hit,
  root: cardConversation,
  childMatch: s.optional(cardConversation),
  ancestorPath: s.array(s.object({ id: POS, title: field.str }), { maxItems: CONVERSATION_TREE_MAX_ANCESTORS }),
  ancestorPathTruncated: field.bool,
  profileLabel: field.str,
  targetConversationId: POS, targetStateChangeSeq: COUNT,
  representative: cardConversation,
  activeSourceId: field.optPosInt,
  activeSource: s.optional(cardConversation),
  waitingConversationId: field.optPosInt,
  waitingSince: field.optNonNegInt,
  runningSince: field.optNonNegInt,
  hasError: field.bool, hasWaiting: field.bool, compacting: field.bool,
  attentionIds: s.optional(s.array(POS)),
  backgroundActive: s.optional(s.literal(true)), childBackgroundActive: s.optional(s.literal(true)),
  tracking: s.optional(s.enum(['open', 'resolved'] as const)),
  trackedAttention: s.optional(s.literal(true)), trackedFailure: s.optional(s.literal(true)),
  activeDescendantCount: COUNT,
})
const option = s.object({ id: field.nonEmpty, label: field.str })
const group = s.object({
  key: field.nonEmpty,
  kind: s.enum(['flat', 'source', 'bucket', 'profile', 'node', 'project', 'date', 'linked'] as const),
  label: field.optStr, count: COUNT, unreadRootCount: field.optNonNegInt, projectionRevision: field.optStr,
})
export const conversationTreeQueryResultSchema = s.object({
  bootId: field.nonEmpty, seq: COUNT, rowsRevision: field.nonEmpty,
  coverage: s.object({
    activity: s.literal('native'), tracking: s.enum(['public', 'unavailable'] as const),
    unavailableDirectories: s.array(field.nonEmpty),
  }),
  counts: s.object({ all: COUNT, needs_attention: COUNT, running: COUNT, unread_done: COUNT, quiet: COUNT, archived: COUNT }),
  metadataRevision: s.optional(field.nonEmpty),
  nextMetadataOffset: field.optNonNegInt,
  options: s.optional(s.object({
    profiles: s.array(option), nodes: s.array(field.nonEmpty), projects: s.array(option),
    hasUnspecifiedProject: field.bool,
    sources: s.object({ human: COUNT, automated: COUNT, archived: COUNT }),
    automatedNeedsAttention: COUNT,
    directories: s.array(s.object({
      key: field.nonEmpty, label: field.str,
      groups: s.array(s.object({ id: field.nonEmpty, label: field.str, archived: field.bool })),
    })),
  })),
  groups: s.array(group),
  page: s.union([s.null(), s.object({
    groupKey: field.nonEmpty, startIndex: COUNT,
    rows: s.array(row, { maxItems: CONVERSATION_TREE_MAX_LIMIT }),
    selection: s.optional(s.array(s.object({ ...hit, root: s.optional(s.object(selectionRoot)) }), { maxItems: CONVERSATION_TREE_MAX_LIMIT })),
    nextCursor: s.optional(cursor), previousCursor: s.optional(cursor),
  }, { not: { required: ['selection'], properties: { rows: { minItems: 1 } } } })]),
})

export type ConversationTreeQuery = Infer<typeof conversationTreeQuerySchema>
export type ConversationTreeQueryResult = Infer<typeof conversationTreeQueryResultSchema>
export type ConversationTreeRow = Infer<typeof row>
export type ConversationTreeCardConversation = Infer<typeof cardConversation>
export type ConversationTreeBucket = Infer<typeof bucket>
