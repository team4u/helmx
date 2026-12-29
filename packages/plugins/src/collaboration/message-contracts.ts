import { CONVERSATION_ACTIVITY_BUCKETS, SCHEMA_PRIMITIVES, s, type Infer } from '@helmx/protocol'
import { draftInputFields } from '../draft-input.js'
import { cid, expectedScopeSchema, scopeSchema } from './contracts.js'
import { executionSchema } from './executions.js'

export const changeId = s.string({ pattern: /\S/, maxLength: 256 })
export const messageId = s.string({ pattern: '^[a-f0-9]{32}$' })
const intent = s.enum(['request', 'append', 'result', 'blocked', 'ack'])
const text = s.string({ pattern: /\S/, maxLength: 32000 })
const scope = s.optional(scopeSchema)
const conversationId = s.optional(cid)
const evidence = s.array(s.object({ conversationId: cid, entryId: conversationId, artifactId: s.optional(changeId), runId: s.optional(changeId) },
  { anyOf: [{ required: ['entryId'] }, { required: ['artifactId'] }, { required: ['runId'] }] }), { minItems: 1, maxItems: 20 })
const materials = { ...draftInputFields, evidence: s.optional(evidence) }
export const sendInput = s.object({
  requestId: changeId, sourceConversationId: conversationId, sourceEntryId: conversationId, expectedScope: expectedScopeSchema,
  targetConversationId: conversationId, targetScope: scope, replyTo: s.optional(messageId), intent: s.optional(intent), requireReply: s.optional(s.boolean()),
  title: s.optional(s.string({ minLength: 1, maxLength: 120, pattern: /^[^\x00-\x1f\x7f]+$/ })), text,
  profileId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })), workspaceId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })),
  nodeId: s.optional(SCHEMA_PRIMITIVES.nodeIdString), cwd: s.optional(s.string({ pattern: /\S/ })),
  requiredWorktreeId: s.optional(s.string({ pattern: /\S/, maxLength: 4096 })), isolation: s.optional(s.enum(['inherit', 'worktree'])), whenBusy: s.optional(s.enum(['steer', 'followUp', 'reject'])), ...materials,
})
const delivery = s.enum(['pending', 'queued', 'delivered', 'failed', 'withdrawn', 'stored'])
const version = s.integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
export const routeFields = { messageId, sourceConversationId: cid, targetConversationId: cid, intent, replyTo: s.optional(messageId), rootMessageId: messageId }
export const messageReceipt = s.object({
  ...routeFields, sourceScope: scope, targetScope: scope, sourceEntryId: conversationId, sentByConversationId: conversationId,
  requireReply: s.boolean(), delivery, createdAt: cid, inputId: s.optional(s.string()), submissionId: conversationId, error: s.optional(s.string()),
  replyConversationId: conversationId, replyScope: scope, handoffVersion: s.optional(version), stoppedWaiting: s.optional(s.literal(true)),
  worktreeId: s.optional(s.string()),
})
export const message = s.extend(messageReceipt, {
  worktreeBoundAt: s.optional(cid), targetEntryId: conversationId, text: s.string(), title: s.optional(s.string()), attachments: draftInputFields.attachments, references: draftInputFields.references,
  evidence: materials.evidence, replyMessageId: s.optional(messageId), waiting: s.boolean(), automatic: s.optional(s.literal(true)),
  executions: s.optional(s.array(executionSchema)), unread: s.optional(s.literal(true)),
})
export const messageQuery = s.object({
  conversationId, range: s.optional(s.enum(['related', 'project', 'global'])), scope, sourceConversationId: conversationId, targetConversationId: conversationId,
  messageId: s.optional(messageId), rootMessageId: s.optional(messageId), replyTo: s.optional(messageId), intent: s.optional(intent), waiting: s.optional(s.boolean()),
  q: s.optional(s.string({ pattern: /\S/, maxLength: 500 })), offset: s.optional(s.integer({ minimum: 0 })), limit: s.optional(s.integer({ minimum: 0, maximum: 100 })),
  after: s.optional(s.object({ createdAt: cid, messageId })),
})
export const messagePage = s.object({ items: s.array(message), total: s.integer(), unavailable: s.array(s.string()) })
export const messageCommand = s.object({ messageId, conversationId })
export const handoffInput = s.object({ messageId, conversationId, expectedHandoffVersion: version, expectedReplyConversationId: cid,
  targetConversationId: cid, targetScope: s.nullable(scopeSchema) })
export const relationQuery = s.object({ conversationId: cid, peerConversationId: conversationId,
  offset: s.optional(version), limit: s.optional(s.integer({ minimum: 0, maximum: 100 })) })
const relationActivity = s.enum(CONVERSATION_ACTIVITY_BUCKETS)
const failed = s.optional(s.literal(true))
const relationRequest = s.object({
  rootMessageId: messageId, title: s.string(), activity: relationActivity, failed, waiting: s.boolean(), unread: s.boolean(),
  resultMessageId: s.optional(messageId), latestMessageId: messageId, targetConversationId: cid, sourceConversationId: cid,
  attentionConversationId: conversationId, sourceEntryId: conversationId, targetEntryId: conversationId, updatedAt: cid,
})
export const relationPage = s.object({
  items: s.array(s.object({ conversationId: cid, source: s.optional(s.literal(true)), restricted: s.optional(s.literal(true)), updatedAt: cid,
    activity: s.optional(relationActivity), unreadCount: s.optional(version), requestCount: s.optional(version), failed })),
  requests: s.optional(s.array(relationRequest)),
})
export const markResultReadInput = s.object({ conversationId: cid, messageId })
export const markResultReadOutput = s.object({ messageId, read: s.literal(true) })
export type RelationQuery = Infer<typeof relationQuery>
export type RelationRequest = Infer<typeof relationRequest>
export type RelationPage = Infer<typeof relationPage>
export type SendInput = Infer<typeof sendInput>
export type MessageReceipt = Infer<typeof messageReceipt>
export type Message = Infer<typeof message>
export type MessageQuery = Infer<typeof messageQuery>
export type MessagePage = Infer<typeof messagePage>
export type MessageCommand = Infer<typeof messageCommand>
export type HandoffInput = Infer<typeof handoffInput>
