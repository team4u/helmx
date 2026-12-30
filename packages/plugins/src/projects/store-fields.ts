import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, assertProfileId, contextResource, conversationResource, isAbsoluteTargetPath, normalizeResources,
  boundWorkspaceFileRef, pathRulesForShape, resourceNameKey, sameJsonValue, targetPathShape, workspaceBinding, workspaceRootRef,
  type HelmxPluginContext, type PluginContextResolver, type ResourceRef, type ResourceTick,
} from '@helmx/protocol'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../notes/scope-contract.js'
import { assertProfileActive, hasControlChar } from '../shared-helpers.js'
import { PROJECTS_PLUGIN_ID, type Project, type ProjectResource } from './contracts.js'

function invalid(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

export function projectRef(id: string): ResourceRef {
  return { provider: PROJECTS_PLUGIN_ID, kind: 'project', id }
}

export const projectReadBinding = {
  kind: 'project', tick: 'read', resolve: ({ projectId }: { projectId: string }) => [projectRef(projectId)],
} as const

export function canAccess(ctx: HelmxPluginContext, chain: readonly ResourceRef[], tick: ResourceTick, conversationId?: number): boolean {
  try {
    ctx.host.assertResourceAccess(chain, tick, conversationId)
    return true
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

export function canRead(ctx: HelmxPluginContext, chain: readonly ResourceRef[], conversationId?: number) {
  return canAccess(ctx, chain, 'read', conversationId)
}

export function canReadMember(ctx: HelmxPluginContext, projectId: string, id: number, conversationId?: number) {
  return canRead(ctx, [conversationResource(id), projectRef(projectId)], conversationId)
}

type WorkspaceLocation = Extract<ProjectResource, { kind: 'file' }> | { kind: 'workspace'; nodeId: string; cwd: string }

export function referenceResolver(ctx: HelmxPluginContext, provider: string) {
  const matches = ctx.consume<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).filter(p => p.pluginId === provider)
  if (matches.length === 1) return matches[0]!.impl
}

// The association is not an ancestor of the file or the referenced object.
export function workspaceReadChain(resource: WorkspaceLocation): ResourceRef[] {
  if (resource.kind === 'workspace') return [workspaceRootRef(workspaceBinding(resource))]
  // Absolute project files use their own containing directory, independent of the project's default workspace.
  const rules = pathRulesForShape(targetPathShape(resource.path))
  const binding = workspaceBinding({ nodeId: resource.nodeId, cwd: rules.dirname(resource.path) })
  return [boundWorkspaceFileRef(binding, rules.basename(resource.path)), workspaceRootRef(binding)]
}

export function assertReferenceReadable(ctx: HelmxPluginContext, { reference }: Extract<ProjectResource, { kind: 'reference' }>, conversationId?: number) {
  const ref = contextResource(reference)
  if (!ref) invalid('Project resources require a live reference')
  const resolver = referenceResolver(ctx, ref.provider)
  if (!resolver) throw new HelmxError('reference_provider_unavailable', '资料提供方不可用', 409)
  // Only the provider knows the owning chain of a conversation-bound reference.
  if (resolver.assertBeforeCommit) {
    resolver.assertBeforeCommit({ reference, conversationId })
  } else {
    ctx.host.assertResourceAccess([ref], 'read', conversationId)
  }
}

export function assertResourceReadable(ctx: HelmxPluginContext, resource: ProjectResource, conversationId?: number) {
  if (resource.kind === 'reference') return assertReferenceReadable(ctx, resource, conversationId)
  const chain = resource.kind === 'noteScope' ? [requireNotesScopeReader(ctx).savedVault(resource)] : workspaceReadChain(resource)
  ctx.host.assertResourceAccess(chain, 'read', conversationId)
}

export function visibleProjectResources(ctx: HelmxPluginContext, project: Project, conversationId?: number) {
  return project.resources.filter(resource => {
    try {
      assertResourceReadable(ctx, resource, conversationId)
      return true
    } catch (error) {
      if (error instanceof HelmxError && ['resource_forbidden', 'reference_provider_unavailable', 'resource_changed', 'vault_changed',
        'node_offline', 'invalid_path', 'not_found', 'project_archived', 'project_not_found', 'validation_error'].includes(error.code)) return false
      throw error
    }
  })
}

export function projectView(ctx: HelmxPluginContext, project: Project, conversationId?: number): Project {
  ctx.host.assertResourceAccess([projectRef(project.id)], 'read', conversationId)
  const resources = visibleProjectResources(ctx, project, conversationId)
  const result = { ...project, resources }
  if (!resources.some(r => r.id === result.defaultWorkspaceId)) delete result.defaultWorkspaceId
  return result
}

export function requireNotesScopeReader(ctx: HelmxPluginContext): NotesScopeReader {
  const [reader, other] = ctx.consume<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID)
  if (other) throw new HelmxError('reference_provider_unavailable', '笔记范围提供方不唯一', 409)
  if (!reader || typeof reader.impl.savedVault !== 'function' || typeof reader.impl.resolveAccess !== 'function') throw new HelmxError('reference_provider_unavailable', '笔记范围授权不可用', 409)
  return reader.impl
}

export function guardScopeRead(ctx: HelmxPluginContext, scope: Extract<ProjectResource, { kind: 'noteScope' }>, caller?: number, path?: string) {
  const reader = requireNotesScopeReader(ctx)
  const chain = reader.resolveAccess(scope, path)
  ctx.host.assertResourceAccess(chain, 'read', caller)
  return { reader, recheck() {
    if (reader !== requireNotesScopeReader(ctx) || !sameJsonValue(chain, reader.resolveAccess(scope, path))) {
      throw new HelmxError('resource_changed', '笔记库绑定已更改', 409)
    }
    ctx.host.assertResourceAccess(chain, 'read', caller)
  } }
}

async function validateNoteScopes(ctx: HelmxPluginContext, resources: ProjectResource[], previous?: Project, caller?: number) {
  const scopes = new Set<string>()
  const checks: Array<() => void> = []
  for (const resource of resources) {
    if (resource.kind !== 'noteScope') continue
    const { vault, nodeId, vaultPath, folder } = resource
    if (!isAbsoluteTargetPath(vaultPath) || hasControlChar(vaultPath) || hasControlChar(folder)) invalid('Invalid Notes location')
    const scopeKey = JSON.stringify([vault, nodeId, vaultPath, folder])
    if (scopes.has(scopeKey)) invalid('Duplicate Notes scope')
    scopes.add(scopeKey)
    // A disconnected source must not prevent unrelated edits to project metadata.
    const old = previous?.resources.find(r => r.id === resource.id)
    if (old?.kind !== 'noteScope' || old.vault !== vault || old.bindingId !== resource.bindingId || old.nodeId !== nodeId || old.vaultPath !== vaultPath || old.folder !== folder) {
      const { reader, recheck } = guardScopeRead(ctx, resource, caller)
      await reader.check(resource)
      checks.push(recheck)
    }
  }
  return checks
}

export async function validateProject(ctx: HelmxPluginContext, project: Project, projects: Project[], previous?: Project, caller?: number) {
  project.name = project.name.trim()
  if (!project.name) invalid('Project name cannot be blank')
  if (projects.some(other => other.id !== project.id && resourceNameKey(other.name) === resourceNameKey(project.name))) {
    throw new HelmxError('project_name_conflict', `Project name '${project.name}' is already in use`, 409)
  }
  project.resources = normalizeResources(project.resources)
  const checks = await validateNoteScopes(ctx, project.resources, previous, caller)
  const workspace = project.resources.find(r => r.id === project.defaultWorkspaceId)
  if (project.defaultWorkspaceId !== undefined && workspace?.kind !== 'workspace') {
    invalid('defaultWorkspaceId must identify a workspace in the project resource list')
  }
  if (project.defaultProfileId !== undefined && project.defaultProfileId !== previous?.defaultProfileId) {
    assertProfileId(project.defaultProfileId)
    const profile = await ctx.host.profiles.get(project.defaultProfileId)
    if (!profile) {
      throw new HelmxError('profile_not_found', `Profile '${project.defaultProfileId}' does not exist`, 404)
    }
    assertProfileActive(ctx.host, profile)
  }
  return () => {
    for (const check of checks) check()
    if (workspace && !sameJsonValue(workspace, previous?.resources.find(r => r.id === previous.defaultWorkspaceId))) {
      assertResourceReadable(ctx, workspace, caller)
    }
  }
}
