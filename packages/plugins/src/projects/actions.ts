import { conversationResource, s, type HelmxPluginContext, type Infer, type PluginActionContext, type PluginActionSpec, type Schema } from '@helmx/protocol'
import { resolveConversationTarget } from '../shared-helpers.js'
import {
  membershipGenerationSchema, membershipSchema, projectConversationIdSchema, projectFields, projectIdSchema, projectSchema,
  type Project, type ProjectMembership,
} from './contracts.js'
import type { ProjectStore } from './store.js'
import { projectSummarySchema, readProjectSummaries, registerProjectMoveCandidates } from './conversation-catalog.js'
import { canRead, projectReadBinding, projectRef, projectView } from './store-fields.js'

const project = { projectId: projectIdSchema }
const move = s.object({ ...project, conversationId: projectConversationIdSchema, fromProjectId: projectIdSchema,
  expectedMembershipGeneration: s.optional(membershipGenerationSchema),
})
const byId = s.object(project)
const create = s.object(projectFields)
const update = s.object({
  ...project, expectedUpdatedAt: s.optional(s.number()), name: s.optional(projectFields.name),
  description: s.optional(s.nullable(projectFields.description)),
  instructions: s.optional(s.nullable(projectFields.instructions)),
  defaultProfileId: s.optional(s.nullable(projectFields.defaultProfileId)),
  defaultWorkspaceId: s.optional(s.nullable(projectFields.defaultWorkspaceId)),
  resources: s.optional(s.nullable(projectFields.resources)),
})
const current = s.object({ conversationId: s.optional(projectConversationIdSchema) })
const list = s.object({
  includeArchived: s.optional(s.boolean()),
  includeActivity: s.optional(s.boolean({ description: 'Count visible root conversations (including archived and automated ones), and include the most recent visible conversation and approval per project.' })),
})
const currentResult = s.object({ project: projectSchema, membership: s.nullable(membershipSchema), membershipGeneration: membershipGenerationSchema })
const listResult = s.object({ projects: s.array(projectSchema), summaries: s.optional(s.array(projectSummarySchema)) })
export type CurrentProject = Infer<typeof currentResult>
export type ProjectListResult = Infer<typeof listResult>
const query = { visibility: 'public', exposeToPrompt: false, readOnly: true, idempotent: true } as const

export type CreateProject = Infer<typeof create>
export type UpdateProject = Infer<typeof update>
export type MoveProjectConversation = Infer<typeof move>

interface Management {
  create(input: CreateProject, caller?: number): Promise<Project>
  update(input: UpdateProject, caller?: number): Promise<Project>
  archive(projectId: string, archived: boolean, caller?: number): Promise<Project>
  remove(projectId: string, caller?: number): Promise<void>
  move(input: MoveProjectConversation, caller?: number): Promise<ProjectMembership>
}

export function registerProjectActions(ctx: HelmxPluginContext, store: ProjectStore, manage: Management): void {
  function read<I, O>(id: string, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>,
    handler: PluginActionSpec<I, O>['handler'], resource?: PluginActionSpec<I, O>['resource']) {
    ctx.action<I, O>({ ...query, id, description, inputSchema, outputSchema, handler, resource })
  }
  function write<I, O>(id: string, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>,
    fn: (input: I, caller?: number) => Promise<O>, resource?: PluginActionSpec<I, O>['resource']) {
    ctx.action<I, O>({
      id, description, inputSchema, outputSchema, visibility: 'public', exposeToPrompt: false, resource,
      handler: (input, caller) => store.exclusive(() => fn(input, caller.conversationId)),
    })
  }
  const manageBinding = { ...projectReadBinding, tick: 'manage' } as const
  const currentOwner = (input: Infer<typeof current>, caller: PluginActionContext) => {
    const id = resolveConversationTarget(input.conversationId, caller)
    const conversation = ctx.host.getConversation(id)
    const record = store.resolveMembership(conversation)
    const owner = projectRef(record.projectId)
    ctx.host.assertResourceAccess([conversationResource(id), owner], 'read', caller.conversationId)
    return { conversation, record, owner }
  }
  registerProjectMoveCandidates(ctx, store)
  read('list', 'List projects, optionally including archived projects.', list, listResult,
    ({ includeArchived, includeActivity }, { conversationId }) => {
      const projects = store.list().filter(p => (includeArchived || p.archivedAt === undefined) && canRead(ctx, [projectRef(p.id)], conversationId))
        .map(p => projectView(ctx, p, conversationId))
      return { projects, ...(includeActivity && { summaries: readProjectSummaries(ctx, projects.map(p => p.id), store, conversationId) }) }
    })
  read('get', 'Read a project by ID, including visible resources and instructions.', byId, projectSchema,
    ({ projectId }, caller) => projectView(ctx, store.require(projectId), caller.conversationId), projectReadBinding)
  read('current', 'Resolve the project for a conversation or --current. membershipGeneration follows the root, including for children. Only roots have explicit membership.',
    current, currentResult, (input, caller) => {
      const { conversation, record } = currentOwner(input, caller)
      return {
        project: projectView(ctx, store.require(record.projectId), caller.conversationId), membershipGeneration: record.generation,
        membership: conversation.parentConversationId === undefined ? record : null,
      }
    }, { kind: 'project', tick: 'read', resolve: (input, caller) => [currentOwner(input, caller).owner] })
  write('create', 'Create a project with a unique name and client-assigned resource IDs.', create, projectSchema, manage.create)
  write('update', 'Edit a project. Use expectedUpdatedAt to guard edits, null to clear optional fields and a full array to replace resources. Replacement requires visibility of every existing resource.',
    update, projectSchema, manage.update, { ...projectReadBinding, tick: 'write' })
  write('archive', 'Hide a project from active lists while retaining its members.', byId, projectSchema,
    (input, caller) => manage.archive(input.projectId, true, caller), manageBinding)
  write('restore', 'Restore an archived project.', byId, projectSchema, (input, caller) => manage.archive(input.projectId, false, caller), manageBinding)
  write('delete', 'Move conversations and their searchable history to the default project, then delete the project and its memory. External resources are preserved.', byId, s.object({ deleted: s.literal(true) }), async (input, caller) => {
    await manage.remove(input.projectId, caller)
    return { deleted: true }
  }, manageBinding)
  write('move', 'Move a top-level conversation and its searchable history. Specify fromProjectId and destination projectId. Pass expectedMembershipGeneration from current to detect intervening moves.', move, membershipSchema, manage.move, manageBinding)
}
