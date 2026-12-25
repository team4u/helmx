import {
  HelmxError, assertProfileId, isAbsoluteTargetPath, isPluginSummaryActive, isProfileOwnerActive, isValidNodeId,
  type HelmxHostApi, type HelmxPluginContext, type Profile,
} from '@helmx/protocol'
import { NOTES_PLUGIN_ID } from '../notes/navigation.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../notes/scope-contract.js'
import { hasControlChar } from '../shared-helpers.js'
import { nameKey } from './resource-names.js'
import type { Project, ProjectResource } from './contracts.js'

function invalid(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

export function findNotesScopeReader(ctx: HelmxPluginContext) {
  return ctx.consume<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID).find(p => p.pluginId === NOTES_PLUGIN_ID)?.impl
}

export function requireNotesScopeReader(ctx: HelmxPluginContext): NotesScopeReader {
  const reader = findNotesScopeReader(ctx)
  if (!reader) throw new HelmxError('reference_provider_unavailable', '笔记插件不可用', 409)
  return reader
}

async function validateResources(ctx: HelmxPluginContext, resources: ProjectResource[], previous?: Project): Promise<void> {
  const ids = new Set<string>()
  const names = new Set<string>()
  const scopes = new Set<string>()
  for (const resource of resources) {
    const key = nameKey(resource.name)
    if (!key) invalid('Resource name cannot be blank')
    if (ids.has(resource.id)) invalid(`Duplicate resource ID '${resource.id}'`)
    if (names.has(key)) invalid(`Duplicate resource name '${resource.name}'`)
    ids.add(resource.id)
    names.add(key)
    if (resource.kind === 'reference') {
      const { provider, id, label } = resource.reference
      if ([provider, id, label].some(value => !value.trim() || value !== value.trim()) || Object.values(resource.reference).some(hasControlChar)) {
        invalid(`Resource '${resource.name}' requires a valid reference provider, ID and label without control characters`)
      }
      continue
    }
    if (!isValidNodeId(resource.nodeId)) invalid(`Invalid node ID for resource '${resource.name}'`)
    if (resource.kind === 'noteScope') {
      const { vault, nodeId, vaultPath, folder } = resource
      if (!isAbsoluteTargetPath(vaultPath) || hasControlChar(vaultPath) || hasControlChar(folder)) invalid('Invalid Notes location')
      const scopeKey = JSON.stringify([vault, nodeId, vaultPath, folder])
      if (scopes.has(scopeKey)) invalid('Duplicate Notes scope')
      scopes.add(scopeKey)
      // A disconnected source must not prevent editing other resources or removing a stale link.
      const old = previous?.resources.find(r => r.id === resource.id)
      if (old?.kind !== 'noteScope' || old.vault !== vault || old.nodeId !== nodeId || old.vaultPath !== vaultPath || old.folder !== folder) {
        await requireNotesScopeReader(ctx).check(resource)
      }
      continue
    }
    const path = resource.kind === 'workspace' ? resource.cwd : resource.path
    if (!isAbsoluteTargetPath(path) || hasControlChar(path) || path.split(/[\\/]/).includes('..')) {
      invalid(`Resource '${resource.name}' requires an absolute path without control characters or '..' segments`)
    }
  }
}

export function assertProjectProfileActive(host: HelmxHostApi, { id, managedByPlugin }: Profile): void {
  if (managedByPlugin === undefined) return
  const active = new Set(host.listPlugins().filter(isPluginSummaryActive).map(plugin => plugin.id))
  if (!isProfileOwnerActive(managedByPlugin, active)) {
    throw new HelmxError('profile_inactive', `Profile '${id}' is unavailable because plugin '${managedByPlugin}' is inactive`, 400, {
      profileId: id, managedByPlugin,
    })
  }
}

export async function validateProject(ctx: HelmxPluginContext, project: Project, projects: Project[], previous?: Project): Promise<void> {
  project.name = project.name.trim()
  if (!project.name) invalid('Project name cannot be blank')
  if (projects.some(other => other.id !== project.id && nameKey(other.name) === nameKey(project.name))) {
    throw new HelmxError('project_name_conflict', `Project name '${project.name}' is already in use`, 409)
  }
  project.resources = project.resources.map(resource => ({ ...resource, name: resource.name.trim() }))
  await validateResources(ctx, project.resources, previous)
  if (project.defaultWorkspaceId !== undefined && !project.resources.some(r => r.kind === 'workspace' && r.id === project.defaultWorkspaceId)) {
    invalid('defaultWorkspaceId must identify a workspace in the project resource list')
  }
  if (project.defaultProfileId !== undefined && project.defaultProfileId !== previous?.defaultProfileId) {
    assertProfileId(project.defaultProfileId)
    const profile = await ctx.host.profiles.get(project.defaultProfileId)
    if (!profile) {
      throw new HelmxError('profile_not_found', `Profile '${project.defaultProfileId}' does not exist`, 404)
    }
    assertProjectProfileActive(ctx.host, profile)
  }
}
