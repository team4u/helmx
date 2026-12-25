import { randomUUID } from 'node:crypto'
import { FORK_INITIALIZER_CAPABILITY_ID, HelmxError, checkSchema, s, type ForkInitializerCapability, type HelmxPluginContext } from '@helmx/protocol'
import {
  asDeletedConversationId, createSerialQueue, getConversationOrUndefined, ignoreConversationNotFound, listAllKvEntries,
} from '../shared-helpers.js'
import { registerProjectActions, type CreateProject, type UpdateProject } from './actions.js'
import {
  PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC, PROJECTS_PLUGIN_ID,
  projectIdSchema, type Project, type ProjectContextCapability, type ProjectDirectory, type ProjectMembership,
} from './contracts.js'
import type { ProjectCoordination, ProjectStore } from './ports.js'
import { discussionSource } from './discussion.js'
import { collectTrees } from './activity.js'
import { withProjectWrite } from './write.js'
import { validateProject } from './store-fields.js'

const inputScope = s.object({ scopeId: s.nullable(projectIdSchema) })

function group(project: Project): ProjectDirectory['groups'][number] {
  const workspace = project.resources.find(r => r.id === project.defaultWorkspaceId)
  return {
    id: project.id, label: project.name,
    ...(project.defaultProfileId !== undefined ? { profileId: project.defaultProfileId } : {}),
    ...(workspace?.kind === 'workspace' ? { nodeId: workspace.nodeId, cwd: workspace.cwd } : {}),
    ...(project.archivedAt !== undefined ? { archived: true } : {}),
    ...(project.mainConversationId !== undefined ? { mainConversationId: project.mainConversationId } : {}),
  }
}

export function createProjectStore(ctx: HelmxPluginContext, deps: {
  coordination: () => ProjectCoordination
  busy: (ids: ReadonlySet<number>) => boolean
}): ProjectStore {
  const projects = ctx.kv<Project | 'deleting'>('projects')
  const memberships = ctx.sessionDoc<ProjectMembership | null>(PROJECT_MEMBERSHIP_DOC, null, { public: true, durable: true })
  const directory = ctx.doc<ProjectDirectory>(PROJECT_DIRECTORY_DOC, { revision: 0, groups: [], byConversation: {} }, { public: true, durable: false })
  const { enqueue, drain } = createSerialQueue()
  const exclusive = <T>(fn: () => Promise<T>) => enqueue(() => withProjectWrite(store, fn))

  function get(id: string): Project | undefined {
    const row = projects.get(id)
    return row === 'deleting' ? undefined : row
  }

  function list(): Project[] {
    return listAllKvEntries(projects).flatMap(({ value }) => value === 'deleting' ? [] : [value])
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  }

  const membership = (id: number) => ignoreConversationNotFound(() => memberships.get(id)) ?? undefined
  const members = (projectId: string) => memberships.listConversationIds().filter(id => membership(id)?.projectId === projectId)

  function requireProject(id: string): Project {
    const project = get(id)
    if (!project) throw new HelmxError('project_not_found', `Project '${id}' does not exist`, 404)
    return project
  }

  function resolve(conversationId: number): Project | undefined {
    const seen = new Set<number>()
    let id = conversationId
    while (!seen.has(id)) {
      seen.add(id)
      const conversation = getConversationOrUndefined(ctx.host, id)
      if (!conversation) return undefined
      if (conversation.parentConversationId === undefined) {
        const record = membership(id)
        return record && get(record.projectId)
      }
      id = conversation.parentConversationId
    }
    throw new HelmxError('conversation_parent_cycle', `Parent cycle at conversation #${id}`, 409)
  }

  function rebuild(): void {
    const groups = list().map(group)
    const ids = new Set(groups.map(g => g.id))
    const byConversation: Record<string, string> = {}
    for (const id of memberships.listConversationIds()) {
      const record = membership(id)
      if (record && ids.has(record.projectId)) byConversation[id] = record.projectId
    }
    directory.set({ revision: directory.get().revision + 1, groups, byConversation })
  }

  function changed(): void {
    directory.update(doc => ({ ...doc, revision: doc.revision + 1 }))
  }

  function persist(project: Project, initial = false): void {
    if (!initial) project.updatedAt = Math.max(Date.now(), project.updatedAt + 1)
    projects.set(project.id, project)
  }

  async function save(project: Project, initial = false): Promise<Project> {
    persist(project, initial)
    rebuild()
    await projects.flush()
    return requireProject(project.id)
  }

  async function create(input: CreateProject): Promise<Project> {
    const now = Date.now()
    const project = { ...input, id: randomUUID(), createdAt: now, updatedAt: now, resources: input.resources ?? [] }
    await validateProject(ctx.host, project, list())
    return save(project, true)
  }

  async function update({ projectId, expectedUpdatedAt, ...patch }: UpdateProject): Promise<Project> {
    const previous = requireProject(projectId)
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== previous.updatedAt) {
      throw new HelmxError('project_conflict', `Project '${projectId}' has changed. Reload it before editing.`, 409, { expectedUpdatedAt, updatedAt: previous.updatedAt })
    }
    const project = { ...previous, name: patch.name ?? previous.name }
    if (patch.resources !== undefined) project.resources = patch.resources ?? []
    for (const key of ['description', 'instructions', 'defaultProfileId', 'defaultWorkspaceId'] as const) {
      if (patch[key] === null) delete project[key]
      else if (patch[key] !== undefined) project[key] = patch[key]
    }
    await validateProject(ctx.host, project, list(), previous)
    return save(project)
  }

  async function archive(projectId: string, archived: boolean): Promise<Project> {
    const project = requireProject(projectId)
    if (archived === (project.archivedAt !== undefined)) return project
    if (archived) project.archivedAt = Date.now()
    else delete project.archivedAt
    return save(project)
  }

  function topLevel(id: number) {
    const conversation = ctx.host.getConversation(id)
    if (conversation.parentConversationId !== undefined) {
      throw new HelmxError('validation_error', `Only top-level conversations can join projects. Conversation #${id} is a child.`, 400)
    }
    return conversation
  }

  function requireMember(projectId: string, id: number): ProjectMembership {
    topLevel(id)
    const record = membership(id)
    if (!record || record.projectId !== projectId) {
      throw new HelmxError('project_membership_conflict', `Conversation #${id} is not a member of project '${projectId}'`, 409)
    }
    return record
  }

  async function setMain(projectId: string, id: number | null): Promise<Project> {
    const project = requireProject(projectId)
    if (id !== null) requireMember(projectId, id)
    if ((project.mainConversationId ?? null) === id) return project
    if (id === null) delete project.mainConversationId
    else project.mainConversationId = id
    return save(project)
  }

  function clearMain(project: Project, id: number): void {
    if (project.mainConversationId !== id) return
    delete project.mainConversationId
    persist(project)
  }

  function busy(id: number): never {
    throw new HelmxError('project_conversation_busy', `Conversation #${id} has active work, a pending approval or a dispatch in progress`, 409)
  }

  // Take one synchronous snapshot while holding the write queue. Do not yield before the membership write.
  function assertMovable(roots: number[]): void {
    if (!roots.length) return
    const { ids, trees } = collectTrees(ctx, roots)
    for (const { members } of trees) {
      for (const c of members) {
        if (ctx.host.isConversationBusy(c.id) || c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0 || c.contextUsage?.compacting || deps.coordination().pending(c.id)) busy(c.id)
      }
    }
    if (deps.busy(ids)) busy(roots[0]!)
  }

  function assertJoinable(project: Project): void {
    if (project.archivedAt !== undefined) throw new HelmxError('project_archived', `Restore project '${project.name}' before attaching conversations`, 409)
  }

  async function join(projectId: string, id: number, fromProjectId?: string, tracking?: ProjectMembership['tracking']): Promise<ProjectMembership> {
    assertJoinable(requireProject(projectId))
    topLevel(id)
    const previous = membership(id)
    if (previous?.projectId === projectId) {
      if (tracking !== undefined && previous.tracking !== tracking) return setTracking(projectId, id, tracking)
      return previous
    }
    if (previous?.projectId !== fromProjectId) {
      throw new HelmxError('project_membership_conflict', `fromProjectId must match the current project of conversation #${id}`, 409, { projectId: previous?.projectId ?? null })
    }
    const source = previous && requireProject(previous.projectId)
    assertMovable([id])
    const record = { projectId, joinedAt: Date.now(), ...(tracking ? { tracking } : {}) }
    memberships.set(id, record)
    if (source) clearMain(source, id)
    rebuild()
    await Promise.all([memberships.flush(), projects.flush()])
    return record
  }

  async function detach(projectId: string, id: number): Promise<void> {
    const project = requireProject(projectId)
    requireMember(projectId, id)
    assertMovable([id])
    memberships.delete(id)
    clearMain(project, id)
    rebuild()
    await Promise.all([memberships.flush(), projects.flush()])
  }

  async function setTracking(projectId: string, id: number, tracking: 'open' | 'resolved' | null): Promise<ProjectMembership> {
    requireProject(projectId)
    const record = requireMember(projectId, id)
    if ((record.tracking ?? null) === tracking) return record
    if (tracking === null) delete record.tracking
    else record.tracking = tracking
    memberships.set(id, record)
    changed()
    await memberships.flush()
    return record
  }

  // A crash between dropping the project and notifying subscribers must leave a retryable deletion.
  async function finishDelete(projectId: string): Promise<void> {
    for (const id of members(projectId)) memberships.delete(id)
    rebuild()
    await Promise.all([memberships.flush(), projects.flush()])
    await deps.coordination().removeProject(projectId)
    await ctx.host.emitEvent(PROJECT_DELETED_EVENT, { projectId }, { broadcast: false })
    projects.delete(projectId)
    await projects.flush()
  }

  async function remove(projectId: string): Promise<void> {
    if (projects.get(projectId) !== 'deleting') {
      requireProject(projectId)
      assertMovable(members(projectId))
      projects.set(projectId, 'deleting')
    }
    await finishDelete(projectId)
  }

  const capability: ProjectContextCapability = { get, list, resolve }
  const store: ProjectStore = {
    ...capability, require: requireProject, membership, members, changed, exclusive,
    // Dispatch already holds the same queue while creating and submitting work.
    async attach(projectId, id, tracking) { await join(projectId, id, undefined, tracking) },
    async track(projectId, id, tracking) { await setTracking(projectId, id, tracking) },
  }
  ctx.provide(PROJECT_CONTEXT_CAPABILITY_ID, capability)
  ctx.provide<ForkInitializerCapability>(FORK_INITIALIZER_CAPABILITY_ID, {
    initializeFork({ sourceConversationId, targetConversationId }) {
      const project = resolve(sourceConversationId)
      if (!project) return
      assertJoinable(project)
      // A fork copies history once. Its main role, tracking and subsequent moves are independent.
      memberships.set(targetConversationId, { projectId: project.id, joinedAt: Date.now() })
      rebuild()
    },
  })
  registerProjectActions(ctx, store, { create, update, archive, remove, join, detach, setMain, setTracking })

  ctx.hook.onInput(async ({ input, conversationId }) => {
    const scope = input.meta?.[PROJECTS_PLUGIN_ID]
    const sources = input.references?.filter(ref => ref.provider === PROJECTS_PLUGIN_ID)
    if (scope === undefined && !sources?.length) return
    if (scope !== undefined && !checkSchema(inputScope, scope)) return { action: 'block', reason: 'Invalid builtin:projects metadata. Supply only a valid scopeId.' }
    try {
      // Dispatch can submit the input while holding exclusive after attaching the target.
      const existing = membership(conversationId)
      const scopeId = scope === undefined ? existing?.projectId : scope.scopeId
      for (const ref of sources ?? []) discussionSource(store, scopeId, ref.id)
      if (scopeId === undefined) return
      if (scopeId === null) {
        if (existing) return { action: 'block', reason: 'Project membership changed. Review the draft before sending.' }
        return
      }
      if (existing) {
        if (existing.projectId !== scopeId) return { action: 'block', reason: 'Use projects.attach to move an existing conversation.' }
        if (requireProject(scopeId).archivedAt !== undefined && !topLevel(conversationId).lastEntryId) return { action: 'block', reason: 'Restore the archived project before using its scope.' }
        return
      }
      await exclusive(async () => {
        const conversation = topLevel(conversationId)
        const used = conversation.lastEntryId || conversation.completionSeq || conversation.status !== 'idle' || conversation.pendingAskCount
        if (used && membership(conversationId)?.projectId !== scopeId) {
          throw new HelmxError('project_membership_conflict', 'Project scope is only accepted on the first input. Use projects.attach to change membership.', 409)
        }
        await join(scopeId, conversationId)
      })
    } catch (error) {
      if (error instanceof HelmxError && error.status < 500) return { action: 'block', reason: error.message }
      throw error
    }
  })

  ctx.host.onEvent('conversation.deleted', async payload => {
    const id = asDeletedConversationId(payload)
    if (id === undefined) return
    await exclusive(async () => {
      // The sessionDoc has already cascaded. A directory rebuild may have dropped the member too.
      const { groups, byConversation } = directory.get()
      const main = groups.find(g => g.mainConversationId === id)
      if (main) clearMain(requireProject(main.id), id)
      if (main || byConversation[id]) rebuild()
      if (main) await projects.flush()
      await deps.coordination().removeConversation(id)
    })
  })

  ctx.service({
    id: 'project-store', start: rebuild, stop: drain,
    reconcile: () => exclusive(async () => {
      for (const { key, value } of listAllKvEntries(projects)) if (value === 'deleting') await finishDelete(key)
      const all = list()
      const ids = new Set(all.map(project => project.id))
      for (const id of memberships.listConversationIds()) {
        const record = membership(id)
        const conversation = getConversationOrUndefined(ctx.host, id)
        if (conversation && (!record || !ids.has(record.projectId) || conversation.parentConversationId !== undefined)) memberships.delete(id)
      }
      for (const project of all) {
        const id = project.mainConversationId
        if (id !== undefined && membership(id)?.projectId !== project.id) clearMain(project, id)
      }
      rebuild()
      await Promise.all([memberships.flush(), projects.flush()])
      await deps.coordination().reconcile()
    }),
  })
  return store
}
