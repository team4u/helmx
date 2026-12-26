import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, type HelmxPluginContext, type PluginKvHandle } from '@helmx/protocol'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECTS_PLUGIN_ID, type ProjectContextCapability } from '../contracts.js'
import { getConversationOrUndefined, listAllKvEntries } from '../shared-helpers.js'
import { PROJECT_MEMBERSHIP_DOC } from '../projects/contracts.js'
import { PROJECT_CONVENTIONS, PROJECT_MEMORY_CHANGED, type ProjectConventions } from './conventions.js'
import type { DreamChangePreview } from './store.js'
import type { DreamProfileRunRecord } from './dream.js'

// Profile IDs cannot contain ':'. Never use the composite key as a path component.
const PREFIX = 'project:'
export const PROJECT_ID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const validId = new RegExp(PROJECT_ID_PATTERN)
export function projectKey(id: string): string {
  if (!validId.test(id)) throw new HelmxError('validation_error', 'Expected a project UUID', 400)
  return PREFIX + id
}
export const projectIdOf = (key: string): string | undefined => key.startsWith(PREFIX) ? key.slice(PREFIX.length) : undefined
export const memoryTarget = (key: string) => {
  const projectId = projectIdOf(key)
  return projectId ? { projectId } : { profileId: key }
}

export const disabledError = (profileId: string, action: string): HelmxError => projectIdOf(profileId)
  ? new HelmxError('memory_disabled_for_project', `Project memory disabled, cannot perform ${action}`, 403, memoryTarget(profileId))
  : new HelmxError('memory_disabled_for_profile', `Profile '${profileId}' has long-term memory disabled; ${action} is forbidden`, 403, { profileId })

export async function assertNotSymlink(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new HelmxError('memory_path_escape', `refusing symbolic link in memory storage: ${path}`, 403, { path })
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

export type MemoryWritePurpose = 'edit' | 'enable' | 'dream'

interface ProjectState {
  initialized?: boolean
  enabled?: boolean
  paused?: boolean
  lastRun?: DreamProfileRunRecord
  lastChange?: DreamChangePreview & { at: number }
}

export class ProjectMemory {
  private rows?: PluginKvHandle<ProjectState>
  constructor(private readonly ctx: HelmxPluginContext) {}

  provideConventions(append: ProjectConventions['append']) {
    this.ctx.provide<ProjectConventions>(PROJECT_CONVENTIONS, {
      enabled: id => !!this.provider?.get(id) && this.read(id).enabled !== false,
      append: async (id, text, check) => {
        await append(id, text, check)
        this.update(id, { initialized: true })
        await this.state.flush()
      },
    })
  }

  private get root() { return join(this.ctx.dataDir, 'projects') }

  private get state() { return this.rows ??= this.ctx.kv<ProjectState>('projects') }
  get provider() { return this.ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)[0]?.impl }

  // A host without Projects is profile-only. A disabled provider cannot establish non-membership.
  resolve(conversationId: number): string | undefined | null {
    const provider = this.provider
    if (provider) return provider.resolve(conversationId)?.id
    // When the owner is disabled, only a confirmed absence permits automatic Profile writes.
    if (!this.ctx.host.listPlugins().some((p) => p.id === PROJECTS_PLUGIN_ID)) return undefined
    // A fork created during downtime can still contain a member's history. Do not infer a project ID.
    const seen = new Set<number>()
    let id: number | undefined = conversationId
    while (id !== undefined) {
      if (seen.has(id) || this.ctx.host.hasStoredSessionDoc(PROJECTS_PLUGIN_ID, PROJECT_MEMBERSHIP_DOC, id) !== false) return null
      seen.add(id)
      const source = getConversationOrUndefined(this.ctx.host, id)
      if (!source) return null
      id = source.parentConversationId ?? source.forkedFrom?.conversationId
    }
    return undefined
  }

  require(id?: string | null): string {
    const provider = this.provider
    if (!provider) throw new HelmxError('project_context_unavailable', 'Project context is unavailable', 409)
    if (!id || !provider.get(id)) throw new HelmxError('project_not_found', 'Project does not exist or this conversation has no project', 404, { projectId: id })
    return projectKey(id)
  }

  read(id: string): ProjectState { return this.state.get(id) ?? {} }
  update(id: string, patch: ProjectState): void {
    this.require(id)
    this.state.set(id, { ...this.read(id), ...patch })
  }

  async configure(id: string, patch: { enabled: boolean } | { paused: boolean }): Promise<void> {
    this.update(id, patch)
    await this.state.flush()
    if ('enabled' in patch) await this.ctx.host.emitEvent(PROJECT_MEMORY_CHANGED, { projectId: id }, { broadcast: false })
  }

  async directory(id: string): Promise<string> {
    projectKey(id)
    const dir = join(this.root, id)
    await assertNotSymlink(this.root)
    await assertNotSymlink(dir)
    return dir
  }

  async write<T>(id: string, purpose: MemoryWritePurpose, fn: () => Promise<T>): Promise<T> {
    const dir = await this.directory(id)
    return this.ctx.host.withFileLock(join(dir, 'MEMORY.md'), async () => {
      const key = this.require(id)
      // Enabling can initialize a disabled project. Dream checks its own guard inside the CAS.
      if (purpose === 'edit' && this.read(id).enabled === false) throw disabledError(key, 'writing memory')
      await mkdir(dir, { recursive: true })
      return fn()
    })
  }

  async listStored(): Promise<string[]> {
    await assertNotSymlink(this.root)
    const entries = await readdir(this.root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return []
      throw err
    })
    return entries.filter((e) => e.isDirectory() && validId.test(e.name)).map((e) => e.name)
  }

  async removeIfDeleted(id: string, onRemoved: (key: string) => void): Promise<void> {
    const dir = await this.directory(id)
    await this.ctx.host.withFileLock(join(dir, 'MEMORY.md'), async () => {
      const provider = this.provider
      if (!provider || provider.get(id)) return
      await rm(dir, { recursive: true, force: true })
      this.state.delete(id)
      onRemoved(projectKey(id))
    })
  }

  async reconcile(onRemoved: (key: string) => void): Promise<void> {
    if (!this.provider) return
    const ids = new Set(await this.listStored())
    for (const row of listAllKvEntries(this.state)) ids.add(row.key)
    const provider = this.provider
    if (!provider) return
    const existing = new Set(provider.list().map((p) => p.id))
    for (const id of ids) if (!existing.has(id)) await this.removeIfDeleted(id, onRemoved)
  }
}
