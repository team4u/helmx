import {
  HelmxError, assertProfileId, isAbsoluteTargetPath, normalizeResources,
  type HelmxPluginContext,
} from '@helmx/protocol'
import { NOTES_PLUGIN_ID } from '../notes/navigation.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../notes/scope-contract.js'
import { assertProfileActive, hasControlChar } from '../shared-helpers.js'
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

async function validateNoteScopes(ctx: HelmxPluginContext, resources: ProjectResource[], previous?: Project): Promise<void> {
  const scopes = new Set<string>()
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
      await requireNotesScopeReader(ctx).check(resource)
    }
  }
}

export async function validateProject(ctx: HelmxPluginContext, project: Project, projects: Project[], previous?: Project): Promise<void> {
  project.name = project.name.trim()
  if (!project.name) invalid('Project name cannot be blank')
  if (projects.some(other => other.id !== project.id && nameKey(other.name) === nameKey(project.name))) {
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
