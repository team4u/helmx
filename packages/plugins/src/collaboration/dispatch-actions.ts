import { DISPATCH_TOOLS_CAPABILITY_ID, HelmxError, SCHEMA_PRIMITIVES, pickDefinedFields, s, type DispatchToolsCapability, type HelmxPluginContext, type Infer, type PluginActionContext } from '@helmx/protocol'
import { draftInputFields } from '../draft-input.js'
import { cid, expectedScopeSchema, scopeSchema } from './contracts.js'

import { changeId, evidence, workDetail, workId as id, workText, workTitle as title } from './work-contracts.js'

const scope = s.optional(scopeSchema)
const requestId = s.optional(changeId)
const kind = s.enum(['result', 'blocked'])
const entryId = s.optional(cid)
const placement = { placement: s.optional(s.literal('inline')), sourceEntryId: s.optional(cid) }
const creationFields = {
  title: s.optional(title), profileId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })), workspaceId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })),
  nodeId: s.optional(SCHEMA_PRIMITIVES.nodeIdString), cwd: s.optional(s.string({ pattern: /\S/ })),
  ...draftInputFields,
}
const dispatchInput = s.object({
  ...placement, parentWorkId: s.optional(id), targetScope: scope, expectedScope: expectedScopeSchema,
  sourceConversationId: s.optional(cid), targetConversationId: s.optional(cid),
  ...creationFields,
  text: workText, requestId,
  whenBusy: s.optional(s.enum(['steer', 'followUp', 'reject'])), isolation: s.optional(s.enum(['inherit', 'worktree'])),
})
const reportInput = s.object({
  dispatchId: id, revision: cid, evidence: s.optional(evidence), conversationId: s.optional(cid), kind, summary: s.string({ pattern: /\S/, maxLength: 8000 }), entryId, requestId,
})
const listInput = s.object({
  scope, dispatchId: s.optional(id), targetConversationId: s.optional(cid), sourceConversationId: s.optional(cid),
  orderBy: s.optional(s.literal('resultAt')),
  afterResult: s.optional(s.object({ createdAt: s.integer({ minimum: 0 }), dispatchId: id })),
  preview: s.optional(s.boolean()),
  limit: s.optional(s.integer({ minimum: 0, maximum: 100 })), offset: s.optional(s.integer({ minimum: 0 })),
})
const identity = { scope, dispatchId: id, sourceConversationId: cid, targetConversationId: cid }
const reportKeys = { reportId: id, kind, entryId }
const recipientConversationId = s.optional(cid)
const reportFields = {
  ...identity, ...reportKeys, revision: cid, evidence: s.optional(evidence), delivery: s.enum(['pending', 'delivered', 'stored']),
  recipientConversationId, error: s.optional(s.string()),
}
const reportOutput = s.object(reportFields)
const dispatchOutput = s.object({ ...identity, worktreeId: s.optional(s.string()) })
const listOutput = s.object({ total: s.integer(), dispatches: s.array(s.object({
  ...identity, ...workDetail, ...placement, independent: s.optional(s.literal(true)), submissionId: s.optional(cid), turnEnded: s.optional(s.literal(true)),
  createdAt: s.number(), text: s.string(), route: s.enum(['main', 'source']), worktreeId: s.optional(s.string()),
  status: s.enum(['preparing', 'sending', 'failed', 'pending', 'blocked', 'result', 'closed']), error: s.optional(s.string()),
  reports: s.array(s.object({ ...reportFields, createdAt: s.number(), summary: s.string(), automaticAsk: s.optional(s.literal(true)) })),
})) })
export type DispatchInput = Infer<typeof dispatchInput>
export type ReportInput = Infer<typeof reportInput>
export type DispatchIdentity = Infer<typeof dispatchOutput>
export type ReportOutput = Infer<typeof reportOutput>
export type DispatchList = Infer<typeof listOutput>

// All delivery, tool and receipt projections share only these routing fields.
export function dispatchRoute({ scope, dispatchId, sourceConversationId, targetConversationId }: DispatchIdentity) {
  return { ...(scope && { scope }), dispatchId, sourceConversationId, targetConversationId }
}
export function dispatchMeta(task: DispatchIdentity) {
  return { renderer: 'collaboration:dispatch', ...dispatchRoute(task) }
}
export function reportMeta(report: ReportOutput) {
  return {
    renderer: 'collaboration:report', ...dispatchRoute(report), reportId: report.reportId, kind: report.kind,
    ...pickDefinedFields(report, 'entryId', 'recipientConversationId'),
  }
}

export function registerDispatchActions(ctx: HelmxPluginContext, handlers: {
  dispatch(input: DispatchInput, context: PluginActionContext): Promise<DispatchIdentity>
  report(input: ReportInput, context: PluginActionContext): Promise<ReportOutput>
  close(input: { dispatchId: string; conversationId?: number; expectedRevision: number }, context:PluginActionContext): Promise<{ closed: true }>
  list(input: Infer<typeof listInput>): DispatchList
}) {
  ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['collaboration_dispatch'] })
  ctx.action<DispatchInput, DispatchIdentity>({
    id: 'dispatch', acceptsFiles: true, exposeToPrompt: false, description: 'Delegate authorized ongoing work to an independent conversation. Check open work before creating, amend an existing work item for corrections. Questions alone never authorize action. Set targetConversationId to continue an existing conversation (including one outside your scope), or omit it to create a peer in your scope with optional title, profileId, workspaceId or explicit nodeId/cwd. Model settings, next-turn overrides, source attachments and references apply only to new conversations. Include all necessary details in text. No history is shared. Reuse requestId on retries. Returns immediately after admission. Do not poll.',
    inputSchema: dispatchInput, outputSchema: dispatchOutput, exposeAsTool: { name: 'collaboration_dispatch' }, scope: { topLevelOnly: true },
    handler(input, context) {
      if (input.targetConversationId !== undefined) {
        if (context.files?.length) throw new HelmxError('validation_error', 'Files require a new conversation', 400)
        const key = Object.keys(input).find(k => Object.hasOwn(creationFields, k))
        if (key) throw new HelmxError('validation_error', `${key} applies only when creating a conversation`, 400)
      }
      if (input.workspaceId !== undefined && (input.nodeId !== undefined || input.cwd !== undefined)) {
        throw new HelmxError('validation_error', 'workspaceId cannot be combined with nodeId or cwd', 400)
      }
      return handlers.dispatch(input, context)
    },
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('collaboration:dispatch') }), projectPresentationMeta: (_, out) => dispatchMeta(out),
  })
  ctx.action<ReportInput, ReportOutput>({
    id: 'report', exposeToPrompt: false, description: 'Report only on a work item assigned to this conversation. Supply its current revision, verified evidence and a concise summary. Use blocked for a concrete obstacle and result for completed work. Reuse requestId on retries. A report is not a new assignment.',
    inputSchema: reportInput, outputSchema: reportOutput, exposeAsTool: { name: 'collaboration_report' }, scope: { topLevelOnly: true },
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('collaboration:report'), delivery: reportFields.delivery, ...reportKeys, recipientConversationId }),
    projectPresentationMeta: (_, out) => ({ ...reportMeta(out), delivery: out.delivery }), handler: handlers.report,
  })
  ctx.action({
    id: 'close_dispatch', exposeToPrompt: false, description: 'Close a pending request without reporting success. Withdraw an unplaced request. Already running conversations continue.',
    inputSchema: s.object({ dispatchId: id, conversationId:s.optional(cid), expectedRevision:cid }), outputSchema: s.object({ closed: s.literal(true) }), handler: handlers.close,
  })
  ctx.action<Infer<typeof listInput>, DispatchList>({
    id: 'dispatches', exposeToPrompt: false, description: 'List dispatches with all reports, newest dispatch first. Set orderBy to resultAt for final results only, newest report first, including undelivered results. Scoped results require current target membership. Use limit=0 to count. For resultAt, preview=true shortens text and summary. Pass the last result’s createdAt and dispatchId in afterResult to read older results.',
    inputSchema: listInput, outputSchema: listOutput, idempotent: true, readOnly: true, handler: handlers.list,
  })
}
