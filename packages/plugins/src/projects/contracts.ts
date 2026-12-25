/** Projects owns membership. Other plugins observe the active provider instead of copying it. */
import { NOTES_VAULT_ID_RE } from '../notes/navigation.js'
import type { ConversationExecution } from '../contracts-types.js'
import { CONVERSATION_DTO_SCHEMAS, s, type ContextReference, type Infer, type Schema, type ConversationSummary } from '@helmx/protocol'

export const PROJECTS_PLUGIN_ID = 'builtin:projects' as const
export const PROJECTS_SCREEN_ID = 'projects' as const
export const PROJECTS_PANEL_ID = 'projects' as const
export const PROJECT_DIRECTORY_DOC = 'directory' as const
export const PROJECT_MEMBERSHIP_DOC = 'membership' as const
export const PROJECT_CONTEXT_CAPABILITY_ID = 'helmx.project-context' as const
export const PROJECT_DELETED_EVENT = 'project.deleted' as const
export const PROJECT_MEMORY_SLOT = 'builtin:projects/memory' as const

export const projectIdSchema = s.string({ minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9-]+$' })
export const projectConversationIdSchema = s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
export const projectNameSchema = s.string({ minLength: 1, maxLength: 120, pattern: '^[^\\x00-\\x1f\\x7f]+$' })
const coordinate = { nodeId: s.string({ minLength: 1, maxLength: 128 }), path: s.string({ minLength: 1, maxLength: 2048 }) }
export const projectReferenceSchema = CONVERSATION_DTO_SCHEMAS.contextReference as unknown as Schema<ContextReference>
const resourceProps = { id: projectIdSchema, name: projectNameSchema }
export const projectResourceSchema = s.union([
  s.object({ ...resourceProps, kind: s.literal('workspace'), nodeId: coordinate.nodeId, cwd: coordinate.path }),
  s.object({ ...resourceProps, kind: s.literal('file'), nodeId: coordinate.nodeId, path: coordinate.path }),
  s.object({ ...resourceProps, kind: s.literal('reference'), reference: projectReferenceSchema }),
  s.object({
    ...resourceProps, kind: s.literal('noteScope'),
    vault: s.string({ pattern: NOTES_VAULT_ID_RE.source, description: 'Notes vault ID from notes.vaults.' }),
    folder: s.string({ maxLength: 512, description: 'Vault-relative folder without a trailing slash. Use the empty string for the entire vault.' }),
    nodeId: coordinate.nodeId, vaultPath: coordinate.path,
  }),
])
export const projectFields = {
  name: projectNameSchema, description: s.optional(s.string({ maxLength: 1000 })), instructions: s.optional(s.string({ maxLength: 8000 })),
  defaultProfileId: s.optional(s.string({ minLength: 1, maxLength: 128 })), defaultWorkspaceId: s.optional(projectIdSchema),
  resources: s.optional(s.array(projectResourceSchema, { maxItems: 64 })),
}
export const projectSchema = s.object({
  ...projectFields, resources: s.array(projectResourceSchema, { maxItems: 64 }), id: projectIdSchema,
  mainConversationId: s.optional(projectConversationIdSchema), archivedAt: s.optional(s.number()), createdAt: s.number(), updatedAt: s.number(),
})
export const membershipSchema = s.object({ projectId: projectIdSchema, joinedAt: s.number(), tracking: s.optional(s.enum(['open', 'resolved'])) })
export type ProjectResource = Infer<typeof projectResourceSchema>
export type Project = Infer<typeof projectSchema>
export type ProjectMembership = Infer<typeof membershipSchema>
export interface ProjectDirectory {
  revision: number
  groups: Array<{ id: string; label: string; profileId?: string; nodeId?: string; cwd?: string; archived?: boolean; mainConversationId?: number }>
  byConversation: Record<string, string>
}
export interface ProjectContextCapability {
  resolve(conversationId: number): Project | undefined
  get(projectId: string): Project | undefined
  list(): Project[]
}
export interface ProjectReport {
  kind: 'result' | 'blocked'
  summary: string
  createdAt: number
  entryId?: number
}
export interface ProjectActivityItem {
  conversation: ConversationSummary
  membership: ProjectMembership
  bucket: 'attention' | 'running' | 'tracking' | 'recent' | 'resolved'
  targetConversationId: number
  report?: ProjectReport
  executions: ConversationExecution[]
}
export interface ProjectActivity {
  items: ProjectActivityItem[]
  unavailable: string[]
  total: number
}
