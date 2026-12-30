import { conversationResource, s, type HelmxPluginContext, type Infer, type PluginActionSpec, type Schema } from '@helmx/protocol'
import { resolveConversationTarget } from '../shared-helpers.js'
import {
  membershipGenerationSchema, membershipSchema, projectConversationIdSchema, projectFields, projectIdSchema, projectSchema,
  type Project, type ProjectMembership,
} from './contracts.js'
import type { ProjectStore } from './store.js'
import { projectSummarySchema, readProjectSummaries, registerProjectMoveCandidates } from './conversation-catalog.js'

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
  includeActivity: s.optional(s.boolean({ description: 'Count all root conversations (including archived and automated ones), and include the most recent conversation and approval per project.' })),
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
  create(input: CreateProject): Promise<Project>
  update(input: UpdateProject): Promise<Project>
  archive(projectId: string, archived: boolean): Promise<Project>
  remove(projectId: string): Promise<void>
  move(input: MoveProjectConversation): Promise<ProjectMembership>
}

export function registerProjectActions(ctx: HelmxPluginContext, store: ProjectStore, manage: Management): void {
  function read<I, O>(id: string, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>, handler: PluginActionSpec<I, O>['handler']) {
    ctx.action<I, O>({ ...query, id, description, inputSchema, outputSchema, handler })
  }
  function write<I, O>(id: string, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>, fn: (input: I) => Promise<O>) {
    ctx.action<I, O>({
      id, description, inputSchema, outputSchema, visibility: 'public', exposeToPrompt: false,
      handler: input => store.exclusive(() => fn(input)),
    })
  }
  registerProjectMoveCandidates(ctx, store)
  read('list', 'List projects, optionally including archived projects.', list, listResult,
    ({ includeArchived, includeActivity }) => {
      const projects = store.list().filter(p => includeArchived || p.archivedAt === undefined)
      return { projects, ...(includeActivity && { summaries: readProjectSummaries(ctx, projects.map(p => p.id), store) }) }
    })
  read('get', 'Read a project by ID, including resources and instructions.', byId, projectSchema,
    ({ projectId }) => store.require(projectId))
  read('current', 'Resolve the project for a conversation or --current. membershipGeneration follows the root, including for children. Only roots have explicit membership.',
    current, currentResult, ({ conversationId }, context) => {
      const id = resolveConversationTarget(conversationId, context)
      const conversation = ctx.host.getConversation(id)
      const record = store.resolveMembership(conversation)
      const project = { provider: ctx.pluginId, kind: 'project', id: record.projectId }
      ctx.host.assertResourceAccess([conversationResource(id), project], 'read')
      ctx.host.assertResourceAccess([project], 'read')
      return {
        project: store.require(record.projectId), membershipGeneration: record.generation,
        membership: conversation.parentConversationId === undefined ? record : null,
      }
    })
  write('create', 'Create a project with a unique name and client-assigned resource IDs.', create, projectSchema, manage.create)
  write('update', 'Edit a project. Use expectedUpdatedAt to guard edits, null to clear optional fields and a full array to replace resources.', update, projectSchema, manage.update)
  write('archive', 'Hide a project from active lists while retaining its members.', byId, projectSchema, input => manage.archive(input.projectId, true))
  write('restore', 'Restore an archived project.', byId, projectSchema, input => manage.archive(input.projectId, false))
  write('delete', 'Move conversations and their searchable history to the default project, then delete the project and its memory. External resources are preserved.', byId, s.object({ deleted: s.literal(true) }), async input => {
    await manage.remove(input.projectId)
    return { deleted: true }
  })
  write('move', 'Move a top-level conversation and its searchable history. Specify fromProjectId and destination projectId. Pass expectedMembershipGeneration from current to detect intervening moves.', move, membershipSchema, manage.move)
}
