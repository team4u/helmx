import {
  HelmxError, checkSchema, type ConversationInit, type ConversationInitializerCapability, type HelmxPluginContext,
} from '@helmx/protocol'
import { DEFAULT_PROJECT_ID, PROJECT_MEMBERSHIP_DOC, PROJECTS_PLUGIN_ID, projectIdSchema, type Project, type ProjectMembership } from './contracts.js'
import { assertResourceReadable } from './store-fields.js'

function placement(ctx: HelmxPluginContext, project: Project, init: ConversationInit) {
  const profileId = init.profileId ?? project.defaultProfileId
  const explicit = init.nodeId !== undefined || init.cwd !== undefined
  if (explicit && init.workspaceId !== undefined) {
    throw new HelmxError('validation_error', 'workspaceId cannot be combined with nodeId or cwd', 400)
  }
  if (init.workspaceId !== undefined && !checkSchema(projectIdSchema, init.workspaceId)) {
    throw new HelmxError('validation_error', 'Invalid workspaceId', 400)
  }
  const workspaceId = explicit ? undefined : init.workspaceId ?? project.defaultWorkspaceId
  if (workspaceId === undefined) return { fields: { profileId, nodeId: init.nodeId, cwd: init.cwd } }
  const workspace = project.resources.find(r => r.id === workspaceId)
  if (workspace?.kind !== 'workspace') {
    throw new HelmxError('validation_error', `Unknown workspace '${workspaceId}' in project '${project.id}'`, 400)
  }
  const recheck = () => assertResourceReadable(ctx, workspace)
  recheck()
  return { fields: { profileId, nodeId: workspace.nodeId, cwd: workspace.cwd }, recheck }
}

export function projectInitializer(
  ctx: HelmxPluginContext, joinable: (id: string) => Project, sourceMembership: (conversationId: number) => ProjectMembership,
  reserve: (projectId: string, id: number, sourceId?: number) => (committed: boolean) => void,
): ConversationInitializerCapability {
  return {
    defaultGroupId: DEFAULT_PROJECT_ID,
    resolve({ init, sourceConversationId }) {
      if (init.scope !== undefined && (init.scope?.pluginId !== PROJECTS_PLUGIN_ID || !checkSchema(projectIdSchema, init.scope.id))) {
        throw new HelmxError('validation_error', 'Expected a builtin:projects scope with a valid project ID', 400)
      }
      const source = sourceConversationId === undefined ? undefined : sourceMembership(sourceConversationId)
      const projectId = source?.projectId ?? init.scope?.id ?? DEFAULT_PROJECT_ID
      if (sourceConversationId !== undefined && (init.workspaceId !== undefined || init.scope && init.scope.id !== projectId)) {
        throw new HelmxError('validation_error', 'A fork inherits its source project and execution environment', 400)
      }
      const project = joinable(projectId)
      const target = sourceConversationId === undefined ? placement(ctx, project, init) : undefined
      return {
        ...target?.fields,
        membership: { name: PROJECT_MEMBERSHIP_DOC, value: { projectId, joinedAt: Date.now(), generation: 1 } satisfies ProjectMembership },
        reserve(id) {
          if (sourceConversationId !== undefined) {
            const current = sourceMembership(sourceConversationId)
            if (current.projectId !== projectId || current.generation !== source?.generation) {
              throw new HelmxError('project_membership_conflict', `Source conversation #${sourceConversationId} changed projects`, 409)
            }
          }
          if (joinable(projectId).updatedAt !== project.updatedAt) {
            throw new HelmxError('project_conflict', `Project '${projectId}' changed during conversation creation`, 409)
          }
          target?.recheck?.()
          return reserve(projectId, id, sourceConversationId)
        },
      }
    },
  }
}
