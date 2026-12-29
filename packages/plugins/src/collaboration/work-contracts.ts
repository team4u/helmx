import { s, type Infer } from '@helmx/protocol'
import { cid, expectedScopeSchema, scopeSchema } from './contracts.js'

export const workId = s.string({ pattern: '^[a-f0-9]{32}$' })
export const workText = s.string({ pattern: /\S/, maxLength: 32000 })
export const workTitle = s.string({ minLength: 1, maxLength: 120, pattern: /^[^\x00-\x1f\x7f]+$/ })
export const changeId = s.string({ pattern: /\S/, maxLength: 256 })
const phase = s.enum(['active', 'waiting', 'blocked', 'review', 'paused', 'completed', 'cancelled', 'uncertain'])
const conversationId = s.optional(cid)
export const workIdentity = { local: s.optional(s.literal(true)), parentWorkId: s.optional(workId), revision: cid }
export const workChange = s.object({
  operation: s.enum(['amend', 'pause', 'resume', 'cancel', 'accept', 'takeover', 'wait']),
  revision: cid,
  text: workText,
  createdAt: cid,
  actor: cid,
  inputIds: s.optional(s.array(s.string())),
})
const operation = s.enum(['amend', 'pause', 'resume', 'cancel', 'accept', 'takeover'])
const ownerVersion = s.integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const ownership = { ownerConversationId: conversationId, ownerVersion, ownerScope: s.optional(scopeSchema) }
const workAsk = s.optional(s.object({ conversationId: cid, askId: s.string() }))
export const nextActor = s.enum(['worker', 'owner', 'user', 'event', 'none'])
const reason = s.enum(['amend', 'resume', 'wait', 'nudge', 'report'])
const notification = s.optional(s.object({ id: workId, reason, error: s.string() }))
const deliveryIssue = s.object({
  revision: cid, reason, error: s.string(), attempts: cid, firstAt: cid, lastAt: cid,
  outcome: s.enum(['pending', 'delivered', 'acknowledged', 'queued', 'withdrawn', 'stored']),
})
export type DeliveryIssue = Infer<typeof deliveryIssue>
export const workDetail = {
  title: s.string(),
  next: s.optional(nextActor),
  notification,
  requiresUser: s.optional(s.literal(true)),
  executionFailed: s.optional(s.literal(true)),
  deliveryIssues: s.optional(s.array(deliveryIssue)),
  summary: s.optional(s.string()),
  ask: workAsk,
  ...workIdentity,
  ...ownership,
  phase: s.optional(phase),
  operations: s.optional(s.array(operation)),
  changes: s.optional(s.array(workChange)),
  sourceScope: s.optional(scopeSchema),
  targetScope: s.optional(scopeSchema),
  decision: s.optional(s.object({ actor: cid, reportId: workId, revision: cid, at: cid, reason: s.string() })),
}
export const evidence = s.array(
  s.object(
    {
      conversationId: cid,
      entryId: s.optional(cid),
      artifactId: s.optional(changeId),
      runId: s.optional(changeId),
    },
    { anyOf: [{ required: ['entryId'] }, { required: ['artifactId'] }, { required: ['runId'] }] },
  ),
  { minItems: 1, maxItems: 20 },
)
export const workView = s.object({
  ...workIdentity,
  workId,
  sourceEntryId: s.optional(cid),
  sourceConversationId: cid,
  targetConversationId: cid,
  ...ownership,
  title: s.string(),
  summary: s.string(),
  phase,
  operations: s.array(operation),
  next: nextActor,
  notification,
  requiresUser: s.optional(s.literal(true)),
  executionFailed: s.optional(s.literal(true)),
  updatedAt: cid,
  scope: s.optional(scopeSchema),
  sourceScope: s.optional(scopeSchema),
  targetScope: s.optional(scopeSchema),
  ask: workAsk,
  submissionId: s.optional(cid),
  completionSeq: s.optional(cid),
  runIds: s.optional(s.array(s.string())),
  hasRunningExecution: s.optional(s.literal(true)),
  reportId: s.optional(workId),
  delivery: s.optional(s.enum(['pending', 'delivered', 'stored'])),
})
export const workQuery = s.object({
  conversationId,
  range: s.optional(s.enum(['related', 'project', 'global'])),
  scope: s.optional(scopeSchema),
  workId: s.optional(workId),
  phase: s.optional(phase),
  q: s.optional(s.string({ pattern: /\S/, maxLength: 500, description: 'Requirements, latest summary, work or conversation title, or # followed by an exact source, worker or current owner conversation ID.' })),
  includeClosed: s.optional(s.boolean()),
  offset: s.optional(s.integer({ minimum: 0 })),
  limit: s.optional(s.integer({ minimum: 0, maximum: 100 })),
})
export const workPage = s.object({ items: s.array(workView), total: s.integer(), unavailable: s.array(s.string()) })
export const workCreate = s.object({
  conversationId,
  title: workTitle,
  text: workText,
  requestId: changeId,
  parentWorkId: s.optional(workId),
  sourceEntryId: s.optional(cid),
})
export const mutation = { workId, conversationId, expectedRevision: cid, requestId: changeId }
export const retryNotification = s.object({ workId, conversationId, expectedRevision: cid, notificationId: workId })
export const workUpdate = s.object({
  ...mutation,
  operation,
  text: s.optional(workText),
  userMessage: s.optional(s.string({ pattern: /\S/, maxLength: 2000, description: 'Public outcome on acceptance, or concrete reason and user action on pause/cancel. Never quote internal reports.' })),
  reportId: s.optional(workId),
  expectedOwnerConversationId: s.optional(s.nullable(cid)),
  expectedOwnerVersion: s.optional(ownerVersion),
  expectedOwnerScope: expectedScopeSchema,
}, {
  oneOf: [
    { properties: { operation: { const: 'takeover' } }, required: ['conversationId', 'expectedOwnerConversationId', 'expectedOwnerVersion', 'expectedOwnerScope'] },
    { properties: { operation: { not: { const: 'takeover' } } }, not: { anyOf: [
      { required: ['expectedOwnerConversationId'] }, { required: ['expectedOwnerVersion'] }, { required: ['expectedOwnerScope'] },
    ] } },
  ],
})
export type WorkView = Infer<typeof workView>
export type WorkPhase = WorkView['phase']
export type WorkQuery = Infer<typeof workQuery>
export type WorkUpdate = Infer<typeof workUpdate>
export type WorkChange = Infer<typeof workChange>
