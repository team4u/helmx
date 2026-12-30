import { lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, type ConversationInput, type HelmxPluginContext, type PluginActionContext, type PluginKvHandle, type PluginSessionDocHandle } from '@helmx/protocol'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECTS_PLUGIN_ID, type ProjectContextCapability } from '../contracts.js'
import { listAllKvEntries } from '../shared-helpers.js'
import { COLLABORATION_PLUGIN_ID, discussionBase } from '../collaboration/contracts.js'
import { DEFAULT_PROJECT_ID } from '../projects/navigation.js'
import { memoryChain, projectKey, projectIdOf, validId } from './access.js'
import { canAccess } from '../resource-access.js'
import { PROJECT_CONVENTIONS, PROJECT_MEMORY_CHANGED, type ProjectConventions } from './conventions.js'
import type { DreamChangePreview } from './store.js'
import type { DreamProfileRunRecord } from './dream.js'

export { projectKey, projectIdOf, PROJECT_ID_PATTERN } from './access.js'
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

export const isContextualEdit = (raw: string) => CONTEXTUAL_EDIT.test(raw.normalize('NFKC').toLowerCase().trimStart())

type ProjectPatterns = Array<{ id: string; name: RegExp }>

export function outsideScope(raw: string, projectId?: string, patterns?: ProjectPatterns, source: 'input' | 'memory' = 'memory'): boolean {
  const normalized = raw.normalize('NFKC')
  if (!projectId) {
    if (PROJECT_POINTER.test(normalized) || NAMED_PROJECT.test(normalized.replace(GENERIC_PROJECT, ' '))) return true
  }
  const text = normalized.toLowerCase()
  if (!projectId && source === 'input' && isContextualEdit(text)) return true
  return patterns?.some(p => p.id !== projectId && (p.name.test(text) || (p.id !== DEFAULT_PROJECT_ID && text.includes(p.id)))) ?? false
}

function projectNamePattern(name: string) {
  const literal = name.trim().normalize('NFKC').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Match names embedded in Chinese prose without treating e.g. “AI” in “email” as a project.
  return new RegExp(`${/^[a-z0-9]/.test(literal) ? '(?<![a-z0-9])' : ''}${literal}${/[a-z0-9]$/.test(literal) ? '(?![a-z0-9])' : ''}`)
}

export class ProjectMemory {
  private rows?: PluginKvHandle<ProjectState>
  private readonly names = new Map<string, { name: string; pattern: RegExp }>()
  private readonly projectInputs: PluginSessionDocHandle<Array<{ id: string; scoped: boolean; foreign: boolean }>>
  readonly priorCandidate: PluginSessionDocHandle<string | null>
  constructor(private readonly ctx: HelmxPluginContext) {
    this.projectInputs = ctx.sessionDoc('project-inputs', [], { durable: false })
    this.priorCandidate = ctx.sessionDoc<string | null>('prior-candidate', null, { durable: false })
    ctx.onCapabilityChanged(PROJECT_CONTEXT_CAPABILITY_ID, () => this.names.clear())
  }

  get patterns() {
    const provider = this.provider
    if (!provider) return undefined
    // The directory is caller-filtered. Cache compiled names, never a caller's visible set.
    return provider.list().map(({ id, name }) => {
      const cached = this.names.get(id)
      const pattern = cached?.name === name ? cached.pattern : projectNamePattern(name)
      this.names.set(id, { name, pattern })
      return { id, name: pattern }
    })
  }

  get scopeKey() {
    return this.patterns?.map(p => `${p.id}:${p.name.source}`).sort().join('\n')
  }

  // Only before_turn sees the original text. Bind the veto to those input IDs so an edit
  // omitting the project name is still checked, without retaining any message content.
  observeInputs(conversationId: number, inputs: readonly ConversationInput[], projectId?: string) {
    const patterns = this.patterns
    this.projectInputs.set(conversationId, inputs.map(i => ({
      id: i.id, scoped: outsideScope(i.text, undefined, patterns, 'input'),
      foreign: !projectId || outsideScope(i.text, projectId, patterns),
    })))
  }

  assertTurnScope(key: string, context: PluginActionContext) {
    const inputs = context.turnInputs
    if (!inputs?.length) return
    const id = projectIdOf(key)
    const scoped = context.conversationId !== undefined ? this.projectInputs.get(context.conversationId) : []
    // An external agent can consume a steer without starting another provider request.
    // Unobserved messages cannot safely select an implicit destination.
    const veto = scoped.length > 0 && inputs.some(i => {
      const observed = scoped.find(v => v.id === i.id)
      return !observed || (id ? observed.foreign : observed.scoped)
    })
    if (referencesOtherProject(inputs, id) || veto) {
      throw new HelmxError('memory_scope_ambiguous', 'Project context cannot select a memory destination. Confirm the intended project and use an explicit projectId.', 409)
    }
  }

  assertContentScope(key: string, content: { text: string; description?: string; topic?: string }) {
    if (outsideScope([content.topic, content.description, content.text].join('\n'), projectIdOf(key), this.patterns)) {
      throw new HelmxError('memory_scope_mismatch', 'Keep project-specific material in the intended project only. Verify the destination before writing.', 409)
    }
  }

  provideConventions(append: ProjectConventions['append']) {
    this.ctx.provide<ProjectConventions>(PROJECT_CONVENTIONS, {
      enabled: id => canAccess(() => this.ctx.host.assertResourceAccess(memoryChain(projectKey(id)), 'write')) &&
        !!this.provider?.get(id) && this.read(id).enabled !== false,
      append: async (id, text, check) => {
        const verify = () => {
          this.ctx.host.assertResourceAccess(memoryChain(projectKey(id)), 'write')
          check()
        }
        verify()
        await append(id, text, verify)
        verify()
        this.update(id, { initialized: true })
        await this.state.flush()
      },
    })
  }

  private get root() { return join(this.ctx.dataDir, 'projects') }

  private get state() { return this.rows ??= this.ctx.kv<ProjectState>('projects') }
  get provider() { return this.ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID).find(p => p.pluginId === PROJECTS_PLUGIN_ID)?.impl }

  resolve(conversationId: number): string {
    const project = this.provider?.resolve(conversationId)
    if (!project) throw new HelmxError('project_context_unavailable', 'Cannot resolve project membership', 409, { conversationId })
    return project.id
  }

  require(id: string): string {
    const provider = this.provider
    if (!provider) throw new HelmxError('project_context_unavailable', 'Project context is unavailable', 409)
    if (!provider.get(id)) throw new HelmxError('project_not_found', 'Project does not exist', 404, { projectId: id })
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
      this.ctx.host.assertResourceAccess(memoryChain(key), 'write')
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
      this.names.delete(id)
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
