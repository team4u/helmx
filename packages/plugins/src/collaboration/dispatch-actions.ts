import { DISPATCH_TOOLS_CAPABILITY_ID, HelmxError, errorMessageOf, SCHEMA_PRIMITIVES, pickDefinedFields, s, type HelmxPluginContext, type Infer, type PluginActionContext } from '@helmx/protocol'
import { roleDispatchTools } from '../contracts.js'
import { draftInputFields } from '../draft-input.js'
import { cid, expectedScopeSchema, scopeSchema } from './contracts.js'
import { changeId, evidence, nextActor, identity, kind, reportFields, reportKeys, ownerVersion, workId as id, workText, workTitle } from './work-contracts.js'

const scope = s.optional(scopeSchema)
const requestId = s.optional(changeId)
const entryId = s.optional(cid)
const creationFields = {
  profileId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })), workspaceId: s.optional(s.string({ pattern: /\S/, maxLength: 128 })),
  nodeId: s.optional(SCHEMA_PRIMITIVES.nodeIdString), cwd: s.optional(s.string({ pattern: /\S/ })),
  ...draftInputFields,
}
const dispatchInput = s.object({
  sourceEntryId: entryId, parentWorkId: s.optional(id), targetScope: scope, expectedScope: expectedScopeSchema,
  sourceConversationId: s.optional(cid), targetConversationId: s.optional(cid),
  ...creationFields,
  title: s.optional({ ...workTitle, description: 'Short work title. It also names a new conversation and never renames an existing conversation. If omitted, the title is derived from text.' }),
  text: { ...workText, description: 'Full assignment, including necessary context, requirements and acceptance criteria.' }, requestId,
  whenBusy: s.optional(s.enum(['steer', 'followUp', 'reject'])), isolation: s.optional(s.enum(['inherit', 'worktree'])),
})
const reportInput = s.object({
  workId: id, revision: cid, evidence: s.optional(evidence), conversationId: s.optional(cid), kind, summary: s.string({ pattern: /\S/, maxLength: 8000 }), entryId, requestId,
})
const next = nextActor
const reportOutput = s.object({ ...reportFields, next })
const dispatchOutput = s.object({
  ...identity, worktreeId: s.optional(s.string()), revision: cid, ownerVersion, next,
})
export const requestConflict = () => new HelmxError('request_id_conflict', 'That requestId already identifies a different operation', 409)
export function assertSameRequest(previous: { fingerprint: string }, fingerprint: string) {
  if (previous.fingerprint !== fingerprint) throw requestConflict()
}
export function dispatchDiagnostic(ctx: HelmxPluginContext, error: unknown) {
  return ctx.host.redact(error instanceof HelmxError ? `${error.code}: ${error.message}` : errorMessageOf(error)).slice(0, 500)
}

export type DispatchInput = Infer<typeof dispatchInput>
export type ReportInput = Infer<typeof reportInput>
export type DispatchReceipt = Infer<typeof dispatchOutput>
export type ReportOutput = Infer<typeof reportOutput>

function assertTargetInput(input: DispatchInput, context: PluginActionContext) {
  if (input.targetConversationId === undefined) {
    if (input.targetScope && (input.nodeId !== undefined || input.cwd !== undefined || input.profileId !== undefined)) {
      throw new HelmxError('validation_error', 'Project dispatch uses its configured profile and workspace. Select a project workspace with workspaceId.', 400)
    }
    return
  }
  if (context.files?.length || input.attachments !== undefined || input.references !== undefined) {
    if (context.callerPrincipal) throw new HelmxError('forbidden', 'Scoped callers cannot share materials with an existing conversation', 403)
    if (input.expectedScope === undefined) throw new HelmxError('validation_error', 'Sharing files or references with an existing conversation requires expectedScope', 400)
  }
  const key = Object.keys(input).find(k => Object.hasOwn(creationFields, k) && k !== 'references' && k !== 'attachments')
  if (key) throw new HelmxError('validation_error', `${key} applies only when creating a conversation`, 400)
}

type Route = Omit<DispatchReceipt, 'revision' | 'next' | 'worktreeId' | 'ownerVersion'>
// All delivery, tool and receipt projections share only these routing fields.
export function dispatchRoute({ scope, workId, sourceConversationId, targetConversationId, dispatchedByConversationId }: Route) {
  return { ...(scope && { scope }), workId, sourceConversationId, targetConversationId,
    ...(dispatchedByConversationId !== undefined && { dispatchedByConversationId }) }
}
export function dispatchMeta(task: Route) {
  return { renderer: 'collaboration:dispatch', ...dispatchRoute(task) }
}
export function reportMeta(report: Omit<ReportOutput, 'next'>) {
  return {
    renderer: 'collaboration:report', ...dispatchRoute(report), reportId: report.reportId, kind: report.kind,
    ...pickDefinedFields(report, 'entryId', 'recipientConversationId', 'reportedByConversationId'),
  }
}

export function registerDispatchActions(ctx: HelmxPluginContext, handlers: {
  dispatch(input: DispatchInput, context: PluginActionContext): Promise<DispatchReceipt>
  report(input: ReportInput, context: PluginActionContext): Promise<ReportOutput>
}) {
  ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, roleDispatchTools({
    collaboration_dispatch: { parameter: 'profileId', purpose: 'new conversation for an authorized independent assignment with review' },
  }))
  ctx.action<DispatchInput, DispatchReceipt>({
    id: 'dispatch', acceptsFiles: true, exposeToPrompt: false, description: 'Delegate independent work asynchronously with clear authorization only. Questions alone never authorize delegation. Check open work first. Amend ongoing work or reuse its conversation. Put full requirements in text. targetScope {pluginId,id} uses project defaults. targetConversationId reuses a peer without creation fields like profileId. With both, verify project membership. Omit both to create in your scope. Override source with sourceConversationId. Share only authorized materials. For attachments or references to existing peers pin expectedScope (null if independent). Retry unchanged with the same requestId and title. Returns workId, revision, ownerVersion and next actor at admission. Reports arrive automatically. Never poll or use work_wait for dispatch itself.',
    promptGuidelines: ['Supply a short title in the user’s language, e.g. "Unify conversation status", even with targetConversationId. Keep internal IDs out of the title and put the full brief in text.'],
    inputSchema: dispatchInput, outputSchema: dispatchOutput, exposeAsTool: { name: 'collaboration_dispatch' }, scope: { topLevelOnly: true },
    handler(input, context) {
      assertTargetInput(input, context)
      if (input.workspaceId !== undefined && (input.nodeId !== undefined || input.cwd !== undefined)) {
        throw new HelmxError('validation_error', 'workspaceId cannot be combined with nodeId or cwd', 400)
      }
      return handlers.dispatch(input, context)
    },
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('collaboration:dispatch') }), projectPresentationMeta: (_, out) => dispatchMeta(out),
  })
  ctx.action<ReportInput, ReportOutput>({
    id: 'report', exposeToPrompt: false, description: 'Report on work assigned to conversationId (defaults to the current conversation). Supply workId, current revision, verified evidence and a concise summary. Use blocked for a concrete obstacle and result for completed work. Reuse requestId on retries. Check delivery and next actor, then wait for review or updated requirements.',
    inputSchema: reportInput, outputSchema: reportOutput, exposeAsTool: { name: 'collaboration_report' }, scope: { topLevelOnly: true },
    presentationMetaSchema: s.object({ ...identity, renderer: s.literal('collaboration:report'), delivery: reportFields.delivery, ...reportKeys, recipientConversationId: reportFields.recipientConversationId }),
    projectPresentationMeta: (_, out) => ({ ...reportMeta(out), delivery: out.delivery }), handler: handlers.report,
  })
}
