import { DISPATCH_TOOLS_CAPABILITY_ID, s, type DispatchToolsCapability, type HelmxPluginContext, type Infer, type PluginActionContext } from '@helmx/protocol'
import { DIRECT_WORK_GUIDELINE } from '../dispatch-guidelines.js'
import { projectConversationIdSchema as cid, projectIdSchema as id, projectNameSchema } from './contracts.js'

const requestId = s.optional(s.string({ pattern: /\S/, maxLength: 256 }))
const kind = s.enum(['result', 'blocked'])
const entryId = s.optional(cid)
const dispatchInput = s.object({
  projectId: id, sourceConversationId: s.optional(cid), targetConversationId: s.optional(cid),
  title: s.optional(projectNameSchema), profileId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })), workspaceId: s.optional(id),
  text: s.string({ pattern: /\S/, maxLength: 32000 }), requestId,
  whenBusy: s.optional(s.enum(['steer', 'followUp', 'reject'])), isolation: s.optional(s.enum(['inherit', 'worktree'])),
})
const reportInput = s.object({
  dispatchId: id, conversationId: s.optional(cid), kind, summary: s.string({ pattern: /\S/, maxLength: 8000 }), entryId, requestId,
})
const listInput = s.object({
  projectId: id, dispatchId: s.optional(id), targetConversationId: s.optional(cid), sourceConversationId: s.optional(cid),
  limit: s.optional(s.integer({ minimum: 1, maximum: 100 })), offset: s.optional(s.integer({ minimum: 0 })),
})
const identity = { projectId: id, dispatchId: id, sourceConversationId: cid, targetConversationId: cid }
const reportFields = {
  ...identity, reportId: id, kind, entryId, delivery: s.enum(['pending', 'delivered', 'stored']),
  recipientConversationId: s.optional(cid), error: s.optional(s.string()),
}
const reportOutput = s.object(reportFields)
const dispatchOutput = s.object({ ...identity, worktreeId: s.optional(s.string()) })
const listOutput = s.object({ total: s.integer(), dispatches: s.array(s.object({
  ...identity, createdAt: s.number(), text: s.string(), route: s.enum(['main', 'source']), worktreeId: s.optional(s.string()),
  status: s.enum(['preparing', 'sending', 'failed', 'pending', 'blocked', 'result', 'closed']), error: s.optional(s.string()),
  reports: s.array(s.object({ ...reportFields, createdAt: s.number(), summary: s.string() })),
})) })
export type DispatchInput = Infer<typeof dispatchInput>
export type ReportInput = Infer<typeof reportInput>
export type DispatchIdentity = Infer<typeof dispatchOutput>
export type ReportOutput = Infer<typeof reportOutput>
export type DispatchList = Infer<typeof listOutput>

export function dispatchMeta({ projectId, dispatchId, sourceConversationId, targetConversationId }: DispatchIdentity) {
  return { renderer: 'projects:dispatch', projectId, dispatchId, sourceConversationId, targetConversationId }
}
export function reportMeta(report: ReportOutput) {
  return { ...dispatchMeta(report), renderer: 'projects:report', reportId: report.reportId, kind: report.kind,
    ...(report.entryId !== undefined ? { entryId: report.entryId } : {}),
    ...(report.recipientConversationId !== undefined ? { recipientConversationId: report.recipientConversationId } : {}) }
}

export function registerDispatchActions(ctx: HelmxPluginContext, handlers: {
  dispatch(input: DispatchInput, context: PluginActionContext): Promise<DispatchIdentity>
  report(input: ReportInput, context: PluginActionContext): Promise<ReportOutput>
  close(input: { projectId: string; dispatchId: string }): Promise<{ closed: true }>
  list(input: Infer<typeof listInput>): DispatchList
}) {
  ctx.provide<DispatchToolsCapability>(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['projects_dispatch'] })
  ctx.action<DispatchInput, DispatchIdentity>({
    id: 'dispatch', exposeToPrompt: false, description: 'Delegate long-running project work to a peer. Set targetConversationId to continue an existing project conversation, or omit it to create a peer with optional title, profileId and workspaceId. Reuse requestId on retries. Returns immediately after admission. Do not poll.',
    inputSchema: dispatchInput, outputSchema: dispatchOutput, exposeAsTool: { name: 'projects_dispatch' }, scope: { topLevelOnly: true },
    promptGuidelines: [DIRECT_WORK_GUIDELINE], handler: handlers.dispatch,
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('projects:dispatch') }), projectPresentationMeta: (_, out) => dispatchMeta(out),
  })
  ctx.action<ReportInput, ReportOutput>({
    id: 'report', exposeToPrompt: false, description: 'Report only on a project dispatch assigned to this conversation. Use blocked for a concrete obstacle and result for completed work. Reuse requestId on retries. A report is not a new assignment.',
    inputSchema: reportInput, outputSchema: reportOutput, exposeAsTool: { name: 'projects_report' }, scope: { topLevelOnly: true },
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('projects:report'), delivery: reportFields.delivery, reportId: id, kind, entryId, recipientConversationId: s.optional(cid) }),
    projectPresentationMeta: (_, out) => ({ ...reportMeta(out), delivery: out.delivery }), handler: handlers.report,
  })
  ctx.action({
    id: 'close_dispatch', exposeToPrompt: false, description: 'Close a pending project request without reporting success. Withdraw an unplaced request. Already running conversations continue.',
    inputSchema: s.object({ projectId: id, dispatchId: id }), outputSchema: s.object({ closed: s.literal(true) }), handler: handlers.close,
  })
  ctx.action<Infer<typeof listInput>, DispatchList>({
    id: 'dispatches', exposeToPrompt: false, description: 'List project dispatches and their reports, newest dispatch first, including undelivered reports.',
    inputSchema: listInput, outputSchema: listOutput, idempotent: true, readOnly: true, handler: handlers.list,
  })
}
