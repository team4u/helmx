import { s, type Infer } from '@helmx/protocol'
import { executionSchema } from './executions.js'
import { cid, expectedScopeSchema, scopeSchema } from './contracts.js'

export const workId = s.string({ pattern: '^[a-f0-9]{32}$' })
export const workText = s.string({ pattern: /\S/, maxLength: 32000 })
export const workTitle = s.string({ minLength: 1, maxLength: 120, pattern: /^[^\x00-\x1f\x7f]+$/ })
export const changeId = s.string({ pattern: /\S/, maxLength: 256 })
const phase = s.enum(['active', 'waiting', 'blocked', 'review', 'paused', 'completed', 'cancelled', 'uncertain'])
const conversationId = s.optional(cid)
const scope = s.optional(scopeSchema)
const operations = ['amend', 'pause', 'resume', 'cancel', 'stop_waiting', 'accept', 'takeover'] as const
const operation = s.enum(operations)
const workChange = s.object({
  operation: s.enum([...operations, 'wait']), revision: cid, text: workText, createdAt: cid, actor: cid,
  inputIds: s.optional(s.array(s.string())),
})
export const ownerVersion = s.integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
export const nextActor = s.enum(['worker', 'owner', 'user', 'event', 'none'])
const reason = s.enum(['amend', 'resume', 'wait', 'nudge', 'report'])
const deliveryIssue = s.object({
  revision: cid, reason, error: s.string(), attempts: cid, firstAt: cid, lastAt: cid,
  outcome: s.enum(['pending', 'delivered', 'acknowledged', 'queued', 'withdrawn', 'stored']),
})
export type DeliveryIssue = Infer<typeof deliveryIssue>
export const evidence = s.array(
  s.object(
    { conversationId: cid, entryId: s.optional(cid), artifactId: s.optional(changeId), runId: s.optional(changeId) },
    { anyOf: [{ required: ['entryId'] }, { required: ['artifactId'] }, { required: ['runId'] }] },
  ),
  { minItems: 1, maxItems: 20 },
)
export const identity = { scope, workId, sourceConversationId: cid, targetConversationId: cid, dispatchedByConversationId: conversationId }
export const kind = s.enum(['result', 'blocked'])
export const reportKeys = { reportId: workId, kind, entryId: s.optional(cid), reportedByConversationId: conversationId }
const delivery = s.enum(['pending', 'delivered', 'stored'])
export const reportFields = {
  ...identity, ...reportKeys, revision: cid, evidence: s.optional(evidence), delivery,
  recipientConversationId: conversationId, error: s.optional(s.string()),
}
const summaryFields = {
  ...identity, local: s.optional(s.literal(true)), parentWorkId: s.optional(workId), revision: cid,
  sourceEntryId: s.optional(cid), sourceScope: scope, targetScope: scope,
  ownerConversationId: conversationId, ownerVersion, ownerScope: scope,
  title: s.string(), summary: s.string(), phase, operations: s.array(operation), next: nextActor,
  notification: s.optional(s.object({ id: workId, reason, error: s.string() })),
  requiresUser: s.optional(s.literal(true)), executionFailed: s.optional(s.literal(true)),
  admission: s.optional(s.enum(['preparing', 'sending', 'failed'])), stoppedWaiting: s.optional(s.literal(true)),
  createdAt: cid, updatedAt: cid,
  ask: s.optional(s.object({ conversationId: cid, askId: s.string() })),
  submissionId: s.optional(cid), completionSeq: s.optional(cid), runIds: s.optional(s.array(s.string())),
  hasRunningExecution: s.optional(s.literal(true)),
  reportId: s.optional(workId), reportAt: s.optional(cid), delivery: s.optional(delivery), recipientConversationId: conversationId,
}
export const workSummary = s.object(summaryFields)
export const workDetail = s.object({
  executions: s.optional(s.array(executionSchema)),
  ...summaryFields, text: s.string(), worktreeId: s.optional(s.string()), independent: s.optional(s.literal(true)),
  lastSubmissionId: s.optional(cid), turnEnded: s.optional(s.literal(true)), error: s.optional(s.string()),
  changes: s.array(workChange), deliveryIssues: s.array(deliveryIssue),
  decision: s.optional(s.object({ actor: cid, reportId: workId, revision: cid, at: cid, reason: s.string() })),
  reports: s.array(s.object({ ...reportFields, createdAt: cid, summary: s.string(), automaticAsk: s.optional(s.literal(true)) })),
  unavailable: s.array(s.string()),
})
const selection = {
  conversationId, range: s.optional(s.enum(['related', 'project', 'global'])), scope,
  sourceConversationId: conversationId, targetConversationId: conversationId, ownerConversationId: conversationId,
}
export const detailQuery = s.object({ ...selection, workId, resultOnly: s.optional(s.boolean()) })
export const workQuery = s.object({
  ...selection, workId: s.optional(workId), phase: s.optional(phase),
  q: s.optional(s.string({ pattern: /\S/, maxLength: 500, description: 'Requirements, latest summary, work or conversation title, or # followed by an exact source, worker or current owner conversation ID.' })),
  includeClosed: s.optional(s.boolean()), orderBy: s.optional(s.enum(['createdAt', 'resultAt'])),
  afterResult: s.optional(s.object({ createdAt: s.integer({ minimum: 0 }), workId })),
  offset: s.optional(s.integer({ minimum: 0 })), limit: s.optional(s.integer({ minimum: 0, maximum: 100 })),
})
export const workPage = s.object({ items: s.array(workSummary), total: s.integer(), unavailable: s.array(s.string()) })
export const workCreate = s.object({ conversationId, title: workTitle, text: workText, requestId: changeId, parentWorkId: s.optional(workId), sourceEntryId: s.optional(cid) })
const version = { workId, conversationId, expectedRevision: cid, expectedOwnerVersion: ownerVersion }
export const mutation = { ...version, requestId: changeId }
export const retryNotification = s.object({ ...version, notificationId: workId })
export const workUpdate = s.object({
  ...mutation, operation, text: s.optional(workText),
  userMessage: s.optional(s.string({ pattern: /\S/, maxLength: 2000, description: 'Public outcome on acceptance, or concrete reason and user action on pause/cancel. Never quote internal reports.' })),
  reportId: s.optional(workId), expectedOwnerConversationId: s.optional(s.nullable(cid)), expectedOwnerScope: expectedScopeSchema,
}, {
  oneOf: [
    { properties: { operation: { const: 'takeover' } }, required: ['conversationId', 'expectedOwnerConversationId', 'expectedOwnerScope'] },
    { properties: { operation: { not: { const: 'takeover' } } }, not: { anyOf: [
      { required: ['expectedOwnerConversationId'] }, { required: ['expectedOwnerScope'] },
    ] } },
  ],
})
export type WorkSummary = Infer<typeof workSummary>
export type WorkDetail = Infer<typeof workDetail>
export type WorkPage = Infer<typeof workPage>
export type WorkPhase = WorkSummary['phase']
export type WorkQuery = Infer<typeof workQuery>
export type DetailQuery = Infer<typeof detailQuery>
export type WorkUpdate = Infer<typeof workUpdate>
export type WorkChange = Infer<typeof workChange>
