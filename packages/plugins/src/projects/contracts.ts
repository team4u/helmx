/** Projects owns membership. Other plugins observe the active provider instead of copying it. */
import type { ConversationActivityItem } from '../collaboration/activity.js'
import { NOTES_VAULT_ID_RE } from '../notes/navigation.js'
import { RESOURCE_MAX_ITEMS, resourceCoordinate, resourceFields, resourceVariants, s, type Infer } from '@helmx/protocol'

export { DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID, PROJECTS_SCREEN_ID, PROJECT_DIRECTORY_DOC, PROJECT_QUERY_REVISION_DOC } from './navigation.js'
export const PROJECTS_PANEL_ID = 'projects' as const
export const PROJECT_MEMBERSHIP_DOC = 'membership' as const
export const PROJECT_CONTEXT_CAPABILITY_ID = 'helmx.project-context' as const
export const PROJECT_DELETED_EVENT = 'project.deleted' as const
export const PROJECT_MEMORY_SLOT = 'builtin:projects/memory' as const

export const projectIdSchema = resourceFields.id
export const projectConversationIdSchema = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export const projectNameSchema = resourceFields.name
export const projectResourceSchema = s.union([
  ...resourceVariants,
  s.object({
    ...resourceFields, kind: s.literal('noteScope'),
    vault: s.string({ pattern: NOTES_VAULT_ID_RE.source, description: 'Notes vault ID from notes.vaults.' }),
    bindingId: s.string({ pattern: '^[0-9a-f]{32}$', description: 'Current vault binding from notes.vaults.' }),
    folder: s.string({ maxLength: 512, description: 'Vault-relative folder without a trailing slash. Use the empty string for the entire vault.' }),
    nodeId: resourceCoordinate.nodeId, vaultPath: resourceCoordinate.path,
  }),
])
export const projectFields = {
  name: projectNameSchema, description: s.optional(s.string({ maxLength: 1000 })), instructions: s.optional(s.string({ maxLength: 8000 })),
  defaultProfileId: s.optional(s.string({ minLength: 1, maxLength: 128 })), defaultWorkspaceId: s.optional(projectIdSchema),
  resources: s.optional(s.array(projectResourceSchema, { maxItems: RESOURCE_MAX_ITEMS })),
}
export const projectSchema = s.object({
  ...projectFields, resources: s.array(projectResourceSchema, { maxItems: RESOURCE_MAX_ITEMS }), id: projectIdSchema,
  archivedAt: s.optional(s.number()), createdAt: s.number(), updatedAt: s.number(),
})
export const membershipGenerationSchema = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export const membershipSchema = s.object({ projectId: projectIdSchema, joinedAt: s.number(), generation: membershipGenerationSchema })
export type ProjectResource = Infer<typeof projectResourceSchema>
export type Project = Infer<typeof projectSchema>
export type ProjectMembership = Infer<typeof membershipSchema>
export interface ProjectDirectory {
  defaultGroupId: string
  revision: number
  groups: Array<{ id: string; label: string; profileId?: string; nodeId?: string; cwd?: string; archived?: boolean }>
  membership: 'session'
}
export interface ProjectContextCapability {
  resolve(conversationId: number): Project | undefined
  get(projectId: string): Project | undefined
  list(): Project[]
}
export type ProjectActivityItem = ConversationActivityItem & { membership: ProjectMembership }
export interface ProjectActivity {
  items: ProjectActivityItem[]
  unavailable: string[]
  total: number
  conversationCount?: number
}

export interface ProjectQueryRevision {
  generation: string
  revision: number
  base: number
  byProject: Record<string, number>
}
