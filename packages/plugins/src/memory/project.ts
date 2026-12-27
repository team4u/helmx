import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, type ConversationInput, type HelmxPluginContext, type PluginActionContext, type PluginKvHandle, type PluginSessionDocHandle } from '@helmx/protocol'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECTS_PLUGIN_ID, type ProjectContextCapability } from '../contracts.js'
import { getConversationOrUndefined, listAllKvEntries } from '../shared-helpers.js'
import { COLLABORATION_PLUGIN_ID, discussionBase } from '../collaboration/contracts.js'
import { PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC } from '../projects/contracts.js'
import { MEMORY_RELAY, type MemoryRelay, PROJECT_CONVENTIONS, PROJECT_MEMORY_CHANGED, type ProjectConventions } from './conventions.js'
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

// A mention can veto an inferred destination. It never selects one, even if there is only one ID.
export function referencesOtherProject(inputs: NonNullable<PluginActionContext['turnInputs']>, projectId?: string): boolean {
  return inputs.some(input => input.references?.some(ref => {
    if (ref.provider === PROJECTS_PLUGIN_ID) return ref.id !== projectId
    if (ref.provider !== COLLABORATION_PLUGIN_ID) return false
    if (!projectId) return true
    // A discussion carries only its edited brief. Do not turn that brief into a permanent project rule.
    const origin = Number(ref.id.split('/', 1)[0])
    const base = discussionBase(origin, { pluginId: PROJECTS_PLUGIN_ID, id: projectId })
    return ref.id !== base && !ref.id.startsWith(`${base}/{`)
  }))
}

// A generic subject like “项目管理” or “Projects 插件” does not identify a destination.
const PROJECT_POINTER = /(?:[这這那][个個]?|本|此|[该該]|[当當]前|另[一1]?[个個]|[我你][们們]?的|其他)[ \t]*(?:项目|項目|专案|專案)|\b(?:this|that|current|our|my|the|another)[ \t]+project\b(?![ \t]+management\b)/i
const GENERIC_PROJECT = /(?:项目|項目|专案|專案)(?:管理|原则|原則)|\b(?:all|every|any|each) projects?\b|\bproject management\b/gi
const NAMED_PROJECT = /(?:项目|項目|专案|專案|\b[Pp]roject\b)[ \t]*(?:[「“"『《]|[A-Z][\w-]*\b)|\b[A-Z][\w-]*[ \t]+[Pp]roject\b|\b[a-zA-Z][\w-]*[ \t]*(?:项目|項目|专案|專案)/
// Standalone revisions with no subject lose their referent when a prior project turn is excluded.
const CONTEXTUAL_EDIT = /^(?:那就?|还是|请)?(?:改成|改为|换成|改回|按刚才|把刚才|把上面|把之前|沿用上面)|^(?:please )?(?:change|switch|revert|update) (?:it|that|this|the above)\b/

export function outsideScope(raw: string, projectId?: string, projects?: ProjectMemory, source: 'input' | 'memory' = 'memory'): boolean {
  const normalized = raw.normalize('NFKC')
  if (!projectId) {
    if (PROJECT_POINTER.test(normalized) || NAMED_PROJECT.test(normalized.replace(GENERIC_PROJECT, ' '))) return true
  }
  const text = normalized.toLowerCase()
  if (!projectId && source === 'input' && CONTEXTUAL_EDIT.test(text.trimStart())) return true
  return projects?.mentionsOtherProject(text, projectId) ?? false
}

function projectNamePattern(name: string) {
  const literal = name.trim().normalize('NFKC').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match names embedded in Chinese prose without treating e.g. “AI” in “email” as a project.
  return new RegExp(`${/^[a-z0-9]/.test(literal) ? '(?<![a-z0-9])' : ''}${literal}${/[a-z0-9]$/.test(literal) ? '(?![a-z0-9])' : ''}`)
}

export class ProjectMemory {
  private rows?: PluginKvHandle<ProjectState>
  private names?: Array<{ id: string; name: RegExp }>
  private readonly projectInputs: PluginSessionDocHandle<Array<{ id: string; scoped: boolean; foreign: boolean }>>
  constructor(private readonly ctx: HelmxPluginContext) {
    this.projectInputs = ctx.sessionDoc('project-inputs', [], { durable: false })
    ctx.host.onEvent('plugin.doc.updated', ({ doc }) => {
      if (doc.pluginId === PROJECTS_PLUGIN_ID && doc.name === PROJECT_DIRECTORY_DOC) this.names = undefined
    })
    ctx.onCapabilityChanged(PROJECT_CONTEXT_CAPABILITY_ID, () => { this.names = undefined })
  }

  private get patterns() {
    const provider = this.provider
    if (!provider) return undefined
    // Only retain public identifiers. Listing the full project store on every turn would load all resources.
    return this.names ??= provider.list().map(({ id, name }) => ({ id, name: projectNamePattern(name) }))
  }

  get scopeKey() {
    return this.patterns?.map(p => `${p.id}:${p.name.source}`).sort().join('\n')
  }

  mentionsOtherProject(text: string, projectId?: string): boolean {
    return this.patterns?.some(p => p.id !== projectId && (text.includes(p.id) || p.name.test(text))) ?? false
  }

  // Only before_turn sees the original text. Bind the veto to those input IDs so an edit
  // omitting the project name is still checked, without retaining any message content.
  observeInputs(conversationId: number, inputs: readonly ConversationInput[], projectId?: string | null) {
    this.projectInputs.set(conversationId, inputs.map(i => ({
      id: i.id, scoped: outsideScope(i.text, undefined, this, 'input'),
      foreign: !!projectId && outsideScope(i.text, projectId, this),
    })))
  }

  // Model calls carry host-stamped inputs. A relay within its own project keeps the usual
  // project tools, but it cannot grant access to the Profile or another project.
  checkTurnWrite(key: string, context: PluginActionContext, input: {
    projectId?: string; profileId?: string; scope?: 'profile' | 'project'; text?: string; topic?: string; description?: string
  }) {
    const id = projectIdOf(key)
    const inputs = context.turnInputs ?? []
    const foreign = referencesOtherProject(inputs, id)
    if (inputs.some(i => i.origin !== 'human')) {
      const target = context.conversationId
      const request = inputs.length === 1 && inputs[0]
      const localRelay = target && id && !foreign && request && request.origin === 'agent' && this.resolve(target) === id &&
        this.ctx.consume<MemoryRelay>(MEMORY_RELAY).some(({ impl }) => {
          const source = impl.parent(target, request.id)
          return source !== undefined && this.resolve(source) === id
        })
      if (!localRelay) throw new HelmxError('memory_human_request_required', 'A forwarded or mixed turn cannot grant permission to change memory', 403)
    }
    // Actions default to Profile even in project conversations. Do not let an omitted
    // selector silently promote a member's request to the Profile.
    const implicitProfile = !id && !input.profileId && !input.scope && context.conversationId !== undefined &&
      inputs.length > 0 && this.resolve(context.conversationId) !== undefined
    const scoped = context.conversationId !== undefined && inputs.length ? this.projectInputs.get(context.conversationId) : []
    // An external agent can consume a steer without starting another provider request.
    // Unobserved messages cannot safely select an implicit destination.
    const veto = scoped.length > 0 && inputs.some(i => {
      const observed = scoped.find(v => v.id === i.id)
      return !observed || (id ? observed.foreign : observed.scoped)
    })
    if (implicitProfile || ((foreign || veto) && !input.projectId)) {
      throw new HelmxError('memory_scope_ambiguous', 'Project context cannot select a memory destination. Confirm the intended project and use an explicit projectId.', 409)
    }
    if (outsideScope([input.topic, input.description, input.text].join('\n'), id, this)) {
      throw new HelmxError('memory_scope_mismatch', 'Keep project-specific material in the intended project only. Verify the destination before writing.', 409)
    }
  }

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
  get provider() { return this.ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID).find(p => p.pluginId === PROJECTS_PLUGIN_ID)?.impl }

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
