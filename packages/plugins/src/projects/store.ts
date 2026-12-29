import { randomUUID } from 'node:crypto'
import {
  FORK_INITIALIZER_CAPABILITY_ID, HelmxError, checkSchema, parseOrThrow, s,
  type ConversationSummary, type ForkInitializerCapability, type HelmxPluginContext,
} from '@helmx/protocol'
import {
  asDeletedConversationId, getConversationOrUndefined, ignoreConversationNotFound, listAllKvEntries, reportPluginError,
} from '../shared-helpers.js'
import { registerProjectActions, type CreateProject, type UpdateProject } from './actions.js'
import {
  PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC, PROJECTS_PLUGIN_ID,
  projectIdSchema, projectSchema, type Project, type ProjectContextCapability, type ProjectDirectory, type ProjectMembership,
} from './contracts.js'
import { createScopeWriter } from '../scope-writes.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, collaboration, type CollaborationScope, type ScopeProvider } from '../collaboration/contracts.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { validateProject } from './store-fields.js'

const inputScope = s.object({ scopeId: s.nullable(projectIdSchema) })

function projectRecord(id: string, value: unknown): Project {
  const project = parseOrThrow(projectSchema, value, `Invalid project record '${id}'`, 'invalid_project_record', 500)
  if (project.id !== id) throw new HelmxError('invalid_project_record', `Invalid project record '${id}': ID differs from its storage key`, 500)
  return project
}

const compareProjects = (a: Project, b: Project) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)

function group(project: Project): ProjectDirectory['groups'][number] {
  const workspace = project.resources.find(r => r.id === project.defaultWorkspaceId)
  return {
    id: project.id, label: project.name,
    ...(project.defaultProfileId !== undefined ? { profileId: project.defaultProfileId } : {}),
    ...(workspace?.kind === 'workspace' ? { nodeId: workspace.nodeId, cwd: workspace.cwd } : {}),
    ...(project.archivedAt !== undefined ? { archived: true } : {}),
  }
}

export function createProjectStore(ctx: HelmxPluginContext, deps: {
  busy: (ids: ReadonlySet<number>) => boolean
}) {
  const projects = ctx.kv<unknown>('projects')
  const memberships = ctx.sessionDoc<ProjectMembership | null>(PROJECT_MEMBERSHIP_DOC, null, { public: true, durable: true })
  // Membership may already have been removed when an interrupted peer creation
  // retries after a restart. An empty conversation alone cannot prove it is new.
  const departed = ctx.sessionDoc('departed', false, { public: false, durable: true })
  const directory = ctx.doc<ProjectDirectory>(PROJECT_DIRECTORY_DOC, { revision: 0, groups: [], membership: 'session' }, { public: true, durable: false })
  const writes = createScopeWriter('project_write_reentrant', 'Cannot change a project from a hook invoked by its own write. Retry after the hook returns.')
  // Capability calls are tracked by the caller's plugin. Protect this provider while queued and through admission.
  let pendingWrites = 0
  async function enqueue<T>(fn: () => Promise<T>) {
    pendingWrites++
    try { return await writes.enqueue(fn) } finally { pendingWrites-- }
  }
  function exclusive<T>(fn: () => Promise<T>) {
    writes.assertIdle()
    return enqueue(fn)
  }

  function get(id: string): Project | undefined {
    const row = projects.get(id)
    return row === undefined || row === 'deleting' ? undefined : projectRecord(id, row)
  }

  function list(): Project[] {
    return listAllKvEntries(projects).flatMap(({ key, value }) => value === 'deleting' ? [] : [projectRecord(key, value)])
      .sort(compareProjects)
  }

  const membership = (id: number) => ignoreConversationNotFound(() => memberships.get(id)) ?? undefined
  const members = (projectId: string, rootId?: number) => (rootId === undefined ? memberships.listConversationIds() : [rootId])
    .filter(id => membership(id)?.projectId === projectId)

  function requireProject(id: string): Project {
    const project = get(id)
    if (!project) throw new HelmxError('project_not_found', `Project '${id}' does not exist`, 404)
    return project
  }

  function resolveMembership(conversation: ConversationSummary | undefined): ProjectMembership | undefined {
    const seen = new Set<number>()
    let current = conversation
    while (current) {
      if (seen.has(current.id)) throw new HelmxError('conversation_parent_cycle', `Parent cycle at conversation #${current.id}`, 409)
      if (current.parentConversationId === undefined) return membership(current.id)
      seen.add(current.id)
      current = getConversationOrUndefined(ctx.host, current.parentConversationId)
    }
  }

  function resolve(conversationId: number): Project | undefined {
    const record = resolveMembership(getConversationOrUndefined(ctx.host, conversationId))
    return record && get(record.projectId)
  }

  function readForDirectory(id: string, value: unknown, report = false): Project | undefined {
    try { return projectRecord(id, value) } catch (error) {
      if (!(error instanceof HelmxError) || error.code !== 'invalid_project_record') throw error
      if (report) reportPluginError(ctx.host, { logTag: 'projects', title: 'Could not index project', detail: error, notify: false })
    }
  }

  function rebuild(): void {
    const valid: Project[] = []
    for (const { key, value } of listAllKvEntries(projects)) {
      if (value === 'deleting') continue
      const project = readForDirectory(key, value)
      if (project) valid.push(project)
    }
    directory.set({ revision: directory.get().revision + 1, groups: valid.sort(compareProjects).map(group), membership: 'session' })
  }

  function reviseMemberships() {
    const current = directory.get()
    directory.set({ ...current, revision: current.revision + 1 })
  }

  // Publish the revision from the same synchronous snapshot as the membership.
  function flushMemberships() {
    reviseMemberships()
    return Promise.all([memberships.flush(), projects.flush()])
  }

  async function save(project: Project, initial = false): Promise<Project> {
    if (!initial) project.updatedAt = Math.max(Date.now(), project.updatedAt + 1)
    projects.set(project.id, projectRecord(project.id, project))
    rebuild()
    await projects.flush()
    return requireProject(project.id)
  }

  async function create(input: CreateProject): Promise<Project> {
    const now = Date.now()
    const project = { ...input, id: randomUUID(), createdAt: now, updatedAt: now, resources: input.resources ?? [] }
    await validateProject(ctx, project, list())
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
    await validateProject(ctx, project, list(), previous)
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

  function busy(id: number): never {
    throw new HelmxError('project_conversation_busy', `Conversation #${id} has active work, a pending approval or a dispatch in progress`, 409)
  }

  // Take one synchronous snapshot while holding the write queue. Do not yield before the membership write.
  function assertMovable(roots: number[], bindingMessageId?: string): void {
    if (!roots.length) return
    const { ids } = collectTrees(ctx, roots)
    const work = collaboration(ctx)
    for (const id of ids) {
      const c = ctx.host.getConversation(id)
      if (ctx.host.isConversationBusy(id) || c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0 || c.contextUsage?.compacting || work?.pending(id, bindingMessageId)) busy(id)
    }
    if (deps.busy(ids)) busy(roots[0]!)
  }

  function assertJoinable(project: Project): void {
    if (project.archivedAt !== undefined) throw new HelmxError('project_archived', `Restore project '${project.name}' before attaching conversations`, 409)
  }

  async function changeMembership(id: number, next?: ProjectMembership, bindingMessageId?: string) {
    assertMovable([id], bindingMessageId)
    if (membership(id)) departed.set(id, true)
    if (next) memberships.set(id, next)
    else memberships.delete(id)
    await flushMemberships()
  }

  async function join(projectId: string, id: number, fromProjectId?: string, bindingMessageId?: string): Promise<ProjectMembership> {
    assertJoinable(requireProject(projectId))
    topLevel(id)
    const previous = membership(id)
    if (previous?.projectId === projectId) return previous
    if (previous?.projectId !== fromProjectId) {
      throw new HelmxError('project_membership_conflict', `fromProjectId must match the current project of conversation #${id}`, 409, { projectId: previous?.projectId ?? null })
    }
    if (previous) requireProject(previous.projectId)
    const record = { projectId, joinedAt: Date.now() }
    await changeMembership(id, record, bindingMessageId)
    return record
  }

  async function detach(projectId: string, id: number): Promise<void> {
    requireProject(projectId)
    topLevel(id)
    if (membership(id)?.projectId !== projectId) {
      throw new HelmxError('project_membership_conflict', `Conversation #${id} is not a member of project '${projectId}'`, 409)
    }
    await changeMembership(id)
  }

  // A crash between dropping the project and notifying subscribers must leave a retryable deletion.
  async function finishDelete(projectId: string): Promise<void> {
    for (const id of members(projectId)) memberships.delete(id)
    rebuild()
    await Promise.all([memberships.flush(), projects.flush()])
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
  const store = { ...capability, require: requireProject, membership, resolveMembership, members, memberIds: memberships.listConversationIds, exclusive }
  function scope(project: Project | undefined): CollaborationScope | undefined {
    if (!project) return
    const { id, defaultProfileId, defaultWorkspaceId, archivedAt, resources } = project
    return {
      id, defaultProfileId, defaultWorkspaceId, archived: archivedAt !== undefined,
      workspaces: resources.flatMap(r => r.kind === 'workspace' ? [{ id: r.id, nodeId: r.nodeId, cwd: r.cwd }] : []),
    }
  }
  ctx.provide<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID, {
    directoryDoc: PROJECT_DIRECTORY_DOC, rootScopeId: id => membership(id)?.projectId,
    get: id => scope(get(id)), resolve: id => scope(resolve(id)),
    // A dispatch owns the write queue through admission. Calling the public attach action here would deadlock.
    exclusive,
    async attach(projectId, id, bindingMessageId) {
      if (!membership(id) && departed.get(id)) {
        throw new HelmxError('dispatch_scope_changed', `Conversation #${id} left a project. Review its membership before dispatching.`, 409)
      }
      await join(projectId, id, undefined, bindingMessageId)
    },
  })
  ctx.provide(PROJECT_CONTEXT_CAPABILITY_ID, capability)
  ctx.provide<ForkInitializerCapability>(FORK_INITIALIZER_CAPABILITY_ID, {
    initializeFork({ sourceConversationId, targetConversationId }) {
      const project = resolve(sourceConversationId)
      if (!project) return
      assertJoinable(project)
      // A fork copies history once. Subsequent moves are independent.
      memberships.set(targetConversationId, { projectId: project.id, joinedAt: Date.now() })
      rebuild()
    },
  })
  registerProjectActions(ctx, store, { create, update, archive, remove, join, detach })

  ctx.hook.onInput(async ({ input, conversationId }) => {
    const scope = input.meta?.[PROJECTS_PLUGIN_ID]
    if (scope === undefined) return
    if (!checkSchema(inputScope, scope)) return { action: 'block', reason: 'Invalid builtin:projects metadata. Supply only a valid scopeId.' }
    try {
      // Dispatch can submit the input while holding exclusive after attaching the target.
      const existing = membership(conversationId)
      const { scopeId } = scope
      if (scopeId === null) {
        if (existing) return { action: 'block', reason: 'Project membership changed. Review the draft before sending.' }
        return
      }
      if (existing) {
        if (existing.projectId !== scopeId) return { action: 'block', reason: 'Use projects.attach to move an existing conversation.' }
        if (requireProject(scopeId).archivedAt !== undefined && !topLevel(conversationId).lastEntryId) return { action: 'block', reason: 'Restore the archived project before using its scope.' }
        return
      }
      await enqueue(async () => {
        const conversation = topLevel(conversationId)
        // A draft can outlive an explicit detach even if no message has reached the timeline yet.
        const used = departed.get(conversationId) || conversation.lastEntryId || conversation.completionSeq || conversation.status !== 'idle' || conversation.pendingAskCount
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
    await enqueue(async () => {
      // The membership document has already cascaded with conversation deletion.
      reviseMemberships()
    })
  })

  ctx.service({
    id: 'project-store', start: rebuild, stop: writes.drain,
    liveTasks: () => pendingWrites ? [`project-store:${pendingWrites}`] : [],
    reconcile: () => enqueue(async () => {
      const ids = new Set<string>()
      for (const { key, value } of listAllKvEntries(projects)) {
        if (value === 'deleting') {
          await finishDelete(key)
          continue
        }
        ids.add(key)
        readForDirectory(key, value, true)
      }
      for (const id of memberships.listConversationIds()) {
        const record = membership(id)
        const conversation = getConversationOrUndefined(ctx.host, id)
        if (conversation && (!record || !ids.has(record.projectId) || conversation.parentConversationId !== undefined)) memberships.delete(id)
      }
      await flushMemberships()
    }),
  })
  return store
}

export type ProjectStore = ReturnType<typeof createProjectStore>
