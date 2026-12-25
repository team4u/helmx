import { s, type HelmxPluginContext, type Infer, type Schema } from '@helmx/protocol'
import { resolveTargetConversationId } from '../shared-helpers.js'
import {
  membershipSchema, projectConversationIdSchema, projectFields, projectIdSchema, projectSchema,
  type Project, type ProjectMembership,
} from './contracts.js'
import { projectAction } from './write.js'
import type { ProjectStore } from './ports.js'

const project = { projectId: projectIdSchema }
const member = { ...project, conversationId: projectConversationIdSchema }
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
const list = s.object({ includeArchived: s.optional(s.boolean()) })
const query = { visibility: 'public', exposeToPrompt: false, readOnly: true, idempotent: true } as const

export type CreateProject = Infer<typeof create>
export type UpdateProject = Infer<typeof update>

interface Management {
  create(input: CreateProject): Promise<Project>
  update(input: UpdateProject): Promise<Project>
  archive(projectId: string, archived: boolean): Promise<Project>
  remove(projectId: string): Promise<void>
  join(projectId: string, conversationId: number, fromProjectId?: string): Promise<ProjectMembership>
  setTracking(projectId: string, conversationId: number, tracking: 'open' | 'resolved' | null): Promise<ProjectMembership>
  detach(projectId: string, conversationId: number): Promise<void>
  setMain(projectId: string, conversationId: number | null): Promise<Project>
}

export function registerProjectActions(ctx: HelmxPluginContext, store: ProjectStore, manage: Management): void {
  ctx.action({
    ...query, id: 'list', description: 'List projects, optionally including archived projects.',
    inputSchema: list, outputSchema: s.object({ projects: s.array(projectSchema) }),
    handler: ({ includeArchived }: Infer<typeof list>) => ({ projects: store.list().filter(p => includeArchived || p.archivedAt === undefined) }),
  })
  ctx.action({
    ...query, id: 'get', description: 'Read a project by ID, including resources and instructions.',
    inputSchema: byId, outputSchema: projectSchema,
    handler: ({ projectId }: Infer<typeof byId>) => store.require(projectId),
  })
  ctx.action({
    ...query, id: 'current', description: 'Resolve the project for a conversation or --current. Only top-level conversations have explicit membership.',
    inputSchema: current, outputSchema: s.object({ project: s.nullable(projectSchema), membership: s.nullable(membershipSchema) }),
    handler: ({ conversationId }: Infer<typeof current>, context) => {
      const id = conversationId ?? resolveTargetConversationId(undefined, context)
      ctx.host.getConversation(id)
      return { project: store.resolve(id) ?? null, membership: store.membership(id) ?? null }
    },
  })

  function write<I, O>(id: string, description: string, inputSchema: Schema<I>, outputSchema: Schema<O>, fn: (input: I) => Promise<O>) {
    ctx.action<I, O>({
      id, description, inputSchema, outputSchema, visibility: 'public', exposeToPrompt: false,
      handler: input => projectAction(store, () => fn(input)),
    })
  }
  write('create', 'Create a project with a unique name and client-assigned resource IDs.', create, projectSchema, manage.create)
  write('update', 'Edit a project. Use expectedUpdatedAt to guard edits, null to clear optional fields and a full array to replace resources.', update, projectSchema, manage.update)
  write('archive', 'Hide a project from active lists while retaining its members.', byId, projectSchema, input => manage.archive(input.projectId, true))
  write('restore', 'Restore an archived project.', byId, projectSchema, input => manage.archive(input.projectId, false))
  write('delete', 'Delete project data and memberships. Conversations and resource targets are preserved.', byId, s.object({ deleted: s.literal(true) }), async input => {
    await manage.remove(input.projectId)
    return { deleted: true }
  })
  write('attach', 'Attach a top-level conversation. To move it, specify its current fromProjectId.',
    s.object({ ...member, fromProjectId: s.optional(projectIdSchema) }), membershipSchema,
    input => manage.join(input.projectId, input.conversationId, input.fromProjectId))
  write('detach', 'Remove a conversation from its project without deleting it.', s.object(member), s.object({ detached: s.literal(true) }), async input => {
    await manage.detach(input.projectId, input.conversationId)
    return { detached: true }
  })
  write('set_main', 'Choose a member as the main conversation, or pass null to clear it.',
    s.object({ ...project, conversationId: s.nullable(projectConversationIdSchema) }), projectSchema,
    input => manage.setMain(input.projectId, input.conversationId))
  write('track', 'Mark a member open or resolved, or pass null to stop tracking.',
    s.object({ ...member, tracking: s.nullable(s.enum(['open', 'resolved'])) }), membershipSchema,
    input => manage.setTracking(input.projectId, input.conversationId, input.tracking))
}
