import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, assertProfileId, contextResource, conversationResource, isAbsoluteTargetPath, normalizeResources,
  boundWorkspaceFileRef, pathRulesForShape, resourceNameKey, targetPathShape, workspaceBinding, workspaceRootRef,
  type HelmxPluginContext, type PluginContextResolver, type ResourceRef,
} from '@helmx/protocol'
import { NOTES_PLUGIN_ID, type NotesVaultInfo } from '../notes/contracts.js'
import { noteResourceChain } from '../notes/resources.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../notes/scope-contract.js'
import { assertProfileActive, hasControlChar } from '../shared-helpers.js'
import { WORKFLOW_PLUGIN_ID } from '../workflow/reference-model.js'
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

export function canRead(ctx: HelmxPluginContext, chain: readonly ResourceRef[], conversationId?: number): boolean {
  try {
    ctx.host.assertResourceAccess(chain, 'read', conversationId)
    return true
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

export function canReadMember(ctx: HelmxPluginContext, projectId: string, id: number, conversationId?: number) {
  return canRead(ctx, [conversationResource(id), projectRef(projectId)], conversationId)
}

type Scope = Extract<ProjectResource, { kind: 'noteScope' }>
type WorkspaceLocation = Extract<ProjectResource, { kind: 'workspace' | 'file' }>

export function referenceResolver(ctx: HelmxPluginContext, provider: string) {
  return ctx.consume<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)?.impl
}

// The association is not an ancestor of the file or the referenced object.
export function workspaceReadChain(resource: WorkspaceLocation): ResourceRef[] {
  if (resource.kind === 'workspace') return [workspaceRootRef(workspaceBinding(resource))]
  // Absolute project files use their own containing directory, independent of the project's default workspace.
  const rules = pathRulesForShape(targetPathShape(resource.path))
  const binding = workspaceBinding({ nodeId: resource.nodeId, cwd: rules.dirname(resource.path) })
  return [boundWorkspaceFileRef(binding, rules.basename(resource.path)), workspaceRootRef(binding)]
}

export function assertReferenceReadable(ctx: HelmxPluginContext, { reference }: Extract<ProjectResource, { kind: 'reference' }>, conversationId: number) {
  const ref = contextResource(reference)
  if (!ref) invalid('Project resources require a live reference')
  const resolver = referenceResolver(ctx, ref.provider)
  if (!resolver || (ref.provider === NOTES_PLUGIN_ID && !resolver.assertBeforeCommit)) {
    throw new HelmxError('reference_provider_unavailable', '资料提供方不可用', 409)
  }
  // Do not invent a one-element chain for a Core reference or a note with an inherited vault policy.
  if (ref.provider !== NOTES_PLUGIN_ID) ctx.host.assertResourceAccess([ref], 'read', conversationId)
  resolver.assertBeforeCommit?.({ reference, conversationId })
}

// Scope pointers have coordinates only. Use a single current catalog per projection and never cache it across turns.
export async function scopeVaults(ctx: HelmxPluginContext, conversationId?: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const { vaults } = await ctx.host.invokeAction(NOTES_PLUGIN_ID, 'vaults', {}, { conversationId, signal }) as { vaults: NotesVaultInfo[] }
  signal?.throwIfAborted()
  return new Map(vaults.map(v => [v.id, v]))
}

export function scopeChain(scope: Scope, vaults: ReadonlyMap<string, NotesVaultInfo>, path?: string): readonly ResourceRef[] {
  const vault = vaults.get(scope.vault)
  if (!vault) throw new HelmxError('not_found', '未找到笔记库', 404)
  if (vault.nodeId !== scope.nodeId || vault.path !== scope.vaultPath) throw new HelmxError('vault_changed', '笔记库已更改，请重新选择', 409)
  if (path !== undefined) {
    try {
      return noteResourceChain({ ...vault, vaultDir: vault.path }, path)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'validation_error') throw new HelmxError('notes_path_escape', '请选择范围内的 Markdown 文件', 403)
      throw error
    }
  }
  return [{ provider: NOTES_PLUGIN_ID, kind: 'vault', id: JSON.stringify([vault.nodeId, vault.id, vault.path, vault.bindingId]) }]
}

export function visibleProjectResources(ctx: HelmxPluginContext, project: Project, conversationId?: number, vaults?: ReadonlyMap<string, NotesVaultInfo>) {
  return project.resources.filter(resource => {
    try {
      if (resource.kind === 'noteScope') return !!vaults && canRead(ctx, scopeChain(resource, vaults), conversationId)
      if (resource.kind !== 'reference') return canRead(ctx, workspaceReadChain(resource), conversationId)
      if (conversationId === undefined) {
        const ref = contextResource(resource.reference)
        return !!ref && ((ref.provider === PROJECTS_PLUGIN_ID && ref.kind === 'project') || (ref.provider === WORKFLOW_PLUGIN_ID && ref.kind === 'definition')) &&
          !!referenceResolver(ctx, ref.provider) && canRead(ctx, [ref])
      }
      assertReferenceReadable(ctx, resource, conversationId)
      return true
    } catch (error) {
      if (error instanceof HelmxError && ['resource_forbidden', 'reference_provider_unavailable', 'resource_changed', 'vault_changed',
        'node_offline', 'invalid_path', 'not_found', 'project_archived', 'project_not_found', 'validation_error'].includes(error.code)) return false
      throw error
    }
  })
}

export function findNotesScopeReader(ctx: HelmxPluginContext) {
  return ctx.consume<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID).find(p => p.pluginId === NOTES_PLUGIN_ID)?.impl
}

export function requireNotesScopeReader(ctx: HelmxPluginContext): NotesScopeReader {
  const reader = findNotesScopeReader(ctx)
  if (!reader) throw new HelmxError('reference_provider_unavailable', '笔记插件不可用', 409)
  return reader
}

async function validateNoteScopes(ctx: HelmxPluginContext, resources: ProjectResource[], previous?: Project): Promise<void> {
  const scopes = new Set<string>()
  let vaults: Map<string, NotesVaultInfo> | undefined
  for (const resource of resources) {
    if (resource.kind !== 'noteScope') continue
    const { vault, nodeId, vaultPath, folder } = resource
    if (!isAbsoluteTargetPath(vaultPath) || hasControlChar(vaultPath) || hasControlChar(folder)) invalid('Invalid Notes location')
    const scopeKey = JSON.stringify([vault, nodeId, vaultPath, folder])
    if (scopes.has(scopeKey)) invalid('Duplicate Notes scope')
    scopes.add(scopeKey)
    // A disconnected source must not prevent editing other resources or removing a stale link.
    const old = previous?.resources.find(r => r.id === resource.id)
    if (old?.kind !== 'noteScope' || old.vault !== vault || old.nodeId !== nodeId || old.vaultPath !== vaultPath || old.folder !== folder) {
      const reader = requireNotesScopeReader(ctx)
      vaults ??= await scopeVaults(ctx)
      const chain = scopeChain(resource, vaults)
      ctx.host.assertResourceAccess(chain, 'read')
      await reader.check(resource)
      ctx.host.assertResourceAccess(chain, 'read')
      if (reader !== requireNotesScopeReader(ctx)) throw new HelmxError('reference_provider_unavailable', '笔记插件已更改', 409)
    }
  }
}

export async function validateProject(ctx: HelmxPluginContext, project: Project, projects: Project[], previous?: Project): Promise<void> {
  project.name = project.name.trim()
  if (!project.name) invalid('Project name cannot be blank')
  if (projects.some(other => other.id !== project.id && resourceNameKey(other.name) === resourceNameKey(project.name))) {
    throw new HelmxError('project_name_conflict', `Project name '${project.name}' is already in use`, 409)
  }
  project.resources = normalizeResources(project.resources)
  await validateNoteScopes(ctx, project.resources, previous)
  if (project.defaultWorkspaceId !== undefined && !project.resources.some(r => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)) {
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
}
