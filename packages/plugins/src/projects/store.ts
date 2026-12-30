import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_INITIALIZER_CAPABILITY_ID, CONVERSATION_MEMBERSHIP_CAPABILITY_ID, HelmxError, checkSchema, conversationResource, parseOrThrow,
  type ConversationMembershipCapability, type ConversationSummary, type HelmxPluginContext,
} from '@helmx/protocol'
import {
  asDeletedConversationId, getConversationOrUndefined, ignoreConversationNotFound, listAllKvEntries,
} from '../shared-helpers.js'
import { registerProjectActions, type CreateProject, type MoveProjectConversation, type UpdateProject } from './actions.js'
import {
  DEFAULT_PROJECT_ID, PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC,
  membershipSchema, projectIdSchema, projectSchema, type Project, type ProjectContextCapability, type ProjectDirectory, type ProjectMembership,
} from './contracts.js'
import { createScopeWriter } from '../scope-writes.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, collaboration, type CollaborationScope, type ScopeProvider } from '../collaboration/contracts.js'
import { collectTrees } from '../collaboration/query-scope.js'
import { canRead, projectRef, projectView, validateProject, visibleProjectResources, workspaceReadChain } from './store-fields.js'
import { projectInitializer } from './initializer.js'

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
  // The host may register the first conversation before the service barriers run.
  if (projects.get(DEFAULT_PROJECT_ID) === undefined) {
    const now = Date.now()
    projects.set(DEFAULT_PROJECT_ID, { id: DEFAULT_PROJECT_ID, name: '个人空间', resources: [], createdAt: now, updatedAt: now })
  }
  const deletions = ctx.kv<true>('deletions')
  const directory = ctx.doc<ProjectDirectory>(PROJECT_DIRECTORY_DOC, {
    revision: 0, defaultGroupId: DEFAULT_PROJECT_ID, groups: [], membership: 'session',
  }, {
    public: true, durable: false,
    project: value => ({ ...value, groups: value.groups.flatMap(group => {
      if (!canRead(ctx, [projectRef(group.id)])) return []
      const { nodeId, cwd, ...summary } = group
      if (!nodeId || !cwd) return [group]
      return [canRead(ctx, workspaceReadChain({ kind: 'workspace', nodeId, cwd })) ? group : summary]
    }) }),
  })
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
    return row === undefined ? undefined : projectRecord(id, row)
  }

  function list(): Project[] {
    return listAllKvEntries(projects).map(({ key, value }) => projectRecord(key, value)).sort(compareProjects)
  }

  function membership(id: number) {
    const record = ignoreConversationNotFound(() => memberships.get(id))
    if (record != null) return parseOrThrow(membershipSchema, record, `Invalid project membership for conversation #${id}`, 'invalid_project_membership', 500)
  }

  function rootMembership(id: number): ProjectMembership {
    const record = membership(id)
    if (!record) throw new HelmxError('invalid_project_membership', `Missing project membership for conversation #${id}`, 500)
    return record
  }
  const members = (projectId: string, rootId?: number) => (rootId === undefined ? memberships.listConversationIds() : [rootId])
    .filter(id => membership(id)?.projectId === projectId)

  function requireProject(id: string): Project {
    const project = get(id)
    if (!project) throw new HelmxError('project_not_found', `Project '${id}' does not exist`, 404)
    return project
  }

  function assertNotDeleting(id: string) {
    if (deletions.get(id)) throw new HelmxError('project_deleting', `Project '${id}' is being deleted`, 409)
  }

  function joinable(id: string) {
    assertNotDeleting(id)
    const project = requireProject(id)
    if (project.archivedAt !== undefined) throw new HelmxError('project_archived', `Restore project '${project.name}' before adding conversations`, 409)
    return project
  }

  function rootOf(conversation: ConversationSummary): number {
    const seen = new Set<number>()
    let current = conversation
    while (current.parentConversationId !== undefined) {
      if (seen.has(current.id)) throw new HelmxError('conversation_parent_cycle', `Parent cycle at conversation #${current.id}`, 409)
      seen.add(current.id)
      current = ctx.host.getConversation(current.parentConversationId)
    }
    return current.id
  }

  function resolveMembership(conversation: ConversationSummary): ProjectMembership {
    return rootMembership(rootOf(conversation))
  }

  ctx.provide<ConversationMembershipCapability>(CONVERSATION_MEMBERSHIP_CAPABILITY_ID, {
    resolveRootMembership(rootConversationId) {
      const { generation, projectId } = rootMembership(rootConversationId)
      requireProject(projectId)
      return { generation, owner: projectRef(projectId) }
    },
  })

  function resolve(conversationId: number): Project | undefined {
    const conversation = getConversationOrUndefined(ctx.host, conversationId)
    return conversation && requireProject(resolveMembership(conversation).projectId)
  }

  function rebuild(): void {
    const current = directory.get()
    directory.set({ ...current, revision: current.revision + 1, groups: list().map(group) })
  }

  function reviseMemberships() {
    const current = directory.get()
    directory.set({ ...current, revision: current.revision + 1 })
  }

  // An uncommitted root is not in the membership index yet. Its fork source can be any descendant.
  const registrations = new Map<number, { projectId: string; sourceId?: number }>()
  function reserve(projectId: string, id: number, sourceId?: number) {
    registrations.set(id, { projectId, sourceId })
    return (committed: boolean) => {
      registrations.delete(id)
      if (committed) reviseMemberships()
    }
  }
  function assertNoRegistrations(projectId: string) {
    for (const [id, registration] of registrations) if (registration.projectId === projectId) busy(id)
  }

  async function save(project: Project, caller: number | undefined, initial = false): Promise<Project> {
    if (!initial) project.updatedAt = Math.max(Date.now(), project.updatedAt + 1)
    projects.set(project.id, projectRecord(project.id, project))
    rebuild()
    await projects.flush()
    return projectView(ctx, requireProject(project.id), caller)
  }

  async function create(input: CreateProject, caller?: number): Promise<Project> {
    const now = Date.now()
    const project = { ...input, id: randomUUID(), createdAt: now, updatedAt: now, resources: input.resources ?? [] }
    const check = () => ctx.host.assertResourceAccess([projectRef(project.id)], 'write', caller)
    check()
    const recheck = await validateProject(ctx, project, list(), undefined, caller)
    check()
    recheck()
    return save(project, caller, true)
  }

  async function update({ projectId, expectedUpdatedAt, ...patch }: UpdateProject, caller?: number): Promise<Project> {
    const check = () => ctx.host.assertResourceAccess([projectRef(projectId)], 'write', caller)
    check()
    assertNotDeleting(projectId)
    const previous = requireProject(projectId)
    if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== previous.updatedAt) {
      throw new HelmxError('project_conflict', `Project '${projectId}' has changed. Reload it before editing.`, 409, { expectedUpdatedAt, updatedAt: previous.updatedAt })
    }
    // A filtered view cannot replace the full set or implicitly clear its hidden default.
    function checkReplacement() {
      if (patch.resources === undefined && patch.defaultWorkspaceId === undefined) return
      const visible = visibleProjectResources(ctx, previous, caller)
      if ((patch.resources !== undefined && visible.length !== previous.resources.length) ||
          (patch.defaultWorkspaceId !== undefined && previous.defaultWorkspaceId && !visible.some(r => r.id === previous.defaultWorkspaceId))) {
        throw new HelmxError('resource_forbidden', '无法用不完整的项目资料替换原配置', 403)
      }
    }
    checkReplacement()
    const project = { ...previous, name: patch.name ?? previous.name }
    if (patch.resources !== undefined) project.resources = patch.resources ?? []
    for (const key of ['description', 'instructions', 'defaultProfileId', 'defaultWorkspaceId'] as const) {
      if (patch[key] === null) delete project[key]
      else if (patch[key] !== undefined) project[key] = patch[key]
    }
    const recheck = await validateProject(ctx, project, list(), previous, caller)
    check()
    checkReplacement()
    recheck()
    return save(project, caller)
  }

  async function archive(projectId: string, archived: boolean, caller?: number): Promise<Project> {
    ctx.host.assertResourceAccess([projectRef(projectId)], 'manage', caller)
    if (archived) assertCustomProject(projectId)
    assertNotDeleting(projectId)
    const project = requireProject(projectId)
    if (archived === (project.archivedAt !== undefined)) return projectView(ctx, project, caller)
    if (archived) {
      assertNoRegistrations(projectId)
      project.archivedAt = Date.now()
    } else delete project.archivedAt
    return save(project, caller)
  }

  function assertCustomProject(id: string) {
    if (id === DEFAULT_PROJECT_ID) throw new HelmxError('default_project_protected', 'The default project cannot be archived or deleted', 409)
  }

  function busy(id: number): never {
    throw new HelmxError('project_conversation_busy', `Conversation #${id} has active work, a pending approval or a dispatch in progress`, 409)
  }

  // Take one synchronous snapshot while holding the write queue. Do not yield before the membership write.
  function assertMovable(roots: number[], from: string, to: string, caller?: number): void {
    const source = projectRef(from), destination = projectRef(to)
    ctx.host.assertResourceAccess([source], 'manage', caller)
    if (!roots.length) return
    ctx.host.assertResourceAccess([destination], 'manage', caller)
    const { ids } = collectTrees(ctx, { complete: roots })
    for (const [id, { sourceId }] of registrations) {
      if (ids.has(id)) busy(id)
      if (sourceId !== undefined && ids.has(sourceId)) busy(sourceId)
    }
    const work = collaboration(ctx)
    for (const id of ids) {
      const target = conversationResource(id)
      ctx.host.assertResourceAccess([target, source], 'manage', caller)
      ctx.host.assertResourceAccess([target, destination], 'manage', caller)
      const c = ctx.host.getConversation(id)
      if (ctx.host.isConversationBusy(id) || c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0 || c.contextUsage?.compacting || work?.pending(id)) busy(id)
    }
    if (deps.busy(ids)) busy(roots[0]!)
  }

  function transfer(id: number, projectId: string, previous: ProjectMembership) {
    const generation = previous.generation + 1
    if (!Number.isSafeInteger(generation)) throw new HelmxError('invalid_project_membership', `Membership generation exhausted for conversation #${id}`, 500)
    const record = { projectId, joinedAt: Date.now(), generation }
    memberships.set(id, record)
    return record
  }

  async function move({ projectId, fromProjectId, conversationId: id, expectedMembershipGeneration }: MoveProjectConversation, caller?: number) {
    ctx.host.assertResourceAccess([projectRef(projectId)], 'manage', caller)
    if (ctx.host.getConversation(id).parentConversationId !== undefined) {
      throw new HelmxError('validation_error', `Only top-level conversations can move. Conversation #${id} is a child.`, 400)
    }
    const previous = rootMembership(id)
    ctx.host.assertResourceAccess([projectRef(previous.projectId)], 'manage', caller)
    ctx.host.assertResourceAccess([conversationResource(id), projectRef(previous.projectId)], 'manage', caller)
    if (previous.projectId !== fromProjectId || (expectedMembershipGeneration !== undefined && previous.generation !== expectedMembershipGeneration)) {
      throw new HelmxError('project_membership_conflict', `Project membership of conversation #${id} has changed`, 409)
    }
    assertNotDeleting(fromProjectId)
    requireProject(fromProjectId)
    joinable(projectId)
    if (projectId === fromProjectId) return previous
    assertMovable([id], fromProjectId, projectId, caller)
    const record = transfer(id, projectId, previous)
    reviseMemberships()
    await memberships.flush()
    ctx.host.assertResourceAccess([conversationResource(id), projectRef(projectId)], 'read', caller)
    return record
  }

  // Keep the source resolvable through the last transfer, then keep just the marker
  // until subscribers have seen the deletion. Both phases can be replayed.
  async function finishDelete(projectId: string, roots: number[]): Promise<void> {
    joinable(DEFAULT_PROJECT_ID)
    try {
      for (const id of roots) transfer(id, DEFAULT_PROJECT_ID, rootMembership(id))
    } finally {
      if (roots.length) reviseMemberships()
    }
    await memberships.flush()
    projects.delete(projectId)
    rebuild()
    await projects.flush()
    await ctx.host.emitEvent(PROJECT_DELETED_EVENT, { projectId }, { broadcast: false })
    deletions.delete(projectId)
    await deletions.flush()
  }

  async function remove(projectId: string, caller?: number): Promise<void> {
    ctx.host.assertResourceAccess([projectRef(projectId)], 'manage', caller)
    assertCustomProject(projectId)
    if (!deletions.get(projectId)) {
      requireProject(projectId)
      assertNoRegistrations(projectId)
      assertMovable(members(projectId), projectId, DEFAULT_PROJECT_ID, caller)
      deletions.set(projectId, true)
    }
    await deletions.flush()
    const roots = members(projectId)
    assertMovable(roots, projectId, DEFAULT_PROJECT_ID, caller)
    await finishDelete(projectId, roots)
  }

  // Internal membership, placement and writes must always see the complete stored configuration.
  const capability: ProjectContextCapability = {
    get(id) {
      const project = get(id)
      return project && projectView(ctx, project)
    },
    list: () => list().filter(p => canRead(ctx, [projectRef(p.id)])).map(p => projectView(ctx, p)),
    resolve(id) {
      const project = resolve(id)
      return project && projectView(ctx, project, id)
    },
  }
  const store = {
    get, list, resolve, require: requireProject, joinable, membership, rootMembership, resolveMembership,
    members, memberIds: memberships.listConversationIds, exclusive,
  }
  function scope(project: Project | undefined): CollaborationScope | undefined {
    if (!project) return
    assertNotDeleting(project.id)
    ctx.host.assertResourceAccess([projectRef(project.id)], 'read')
    const { id, defaultProfileId, defaultWorkspaceId, archivedAt, resources } = project
    return {
      id, defaultProfileId, defaultWorkspaceId, archived: archivedAt !== undefined,
      workspaces: resources.flatMap(r => r.kind === 'workspace' && canRead(ctx, workspaceReadChain(r)) ? [{ id: r.id, nodeId: r.nodeId, cwd: r.cwd }] : []),
    }
  }
  ctx.provide<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID, {
    directoryDoc: PROJECT_DIRECTORY_DOC, defaultScopeId: DEFAULT_PROJECT_ID, rootScopeId: id => membership(id)?.projectId,
    get: id => scope(get(id)), resolve: id => scope(resolve(id)), exclusive,
  })
  ctx.provide(PROJECT_CONTEXT_CAPABILITY_ID, capability)
  const sourceMembership = (id: number) => resolveMembership(ctx.host.getConversation(id))
  ctx.provide(CONVERSATION_INITIALIZER_CAPABILITY_ID, projectInitializer(ctx, projectId => {
    ctx.host.assertResourceAccess([projectRef(projectId)], 'write')
    return joinable(projectId)
  }, sourceMembership, reserve))
  registerProjectActions(ctx, store, { create, update, archive, remove, move })

  ctx.hook.onInput(({ conversationId }) => {
    const { projectId: id } = sourceMembership(conversationId)
    if (deletions.get(id)) return { action: 'block', reason: `Project '${id}' is being deleted` }
  }, { priority: 500 })
  ctx.hook.onAgentSpawn(({ parentConversationId }) => {
    assertNotDeleting(sourceMembership(parentConversationId).projectId)
    return { action: 'continue' }
  }, { priority: 500 })

  ctx.host.onEvent('conversation.deleted', async payload => {
    const id = asDeletedConversationId(payload)
    if (id === undefined) return
    await enqueue(async () => {
      // The membership document has already cascaded with conversation deletion.
      reviseMemberships()
    })
  })

  function validateMemberships() {
    const projectIds = new Set(list().map(p => p.id))
    const stored = new Set(memberships.listConversationIds())
    const parents = new Map<number, number>()
    const valid = new Set<number>()
    ctx.host.visitConversations({ visit({ id, parentConversationId }) {
      if (parentConversationId !== undefined) {
        parents.set(id, parentConversationId)
        return
      }
      const { projectId } = rootMembership(id)
      if (!projectIds.has(projectId)) throw new HelmxError('invalid_project_membership', `Conversation #${id} references missing project '${projectId}'`, 500)
      stored.delete(id)
      valid.add(id)
    } })
    const [extra] = stored
    if (extra !== undefined) throw new HelmxError('invalid_project_membership', `Membership does not belong to a root conversation: #${extra}`, 500)
    for (const id of parents.keys()) {
      const path = []
      let current = id
      while (!valid.has(current)) {
        const parent = parents.get(current)
        if (parent === undefined) throw new HelmxError('invalid_project_membership', `Missing parent or cycle in ancestry of conversation #${id} at #${current}`, 500)
        parents.delete(current)
        path.push(current)
        current = parent
      }
      for (const member of path) valid.add(member)
    }
  }

  ctx.service({
    id: 'project-store', stop: writes.drain,
    liveTasks: () => pendingWrites || registrations.size ? [`project-store:${pendingWrites + registrations.size}`] : [],
    start: () => enqueue(async () => {
      await projects.flush()
      joinable(DEFAULT_PROJECT_ID)
      validateMemberships()
      for (const { key, value } of listAllKvEntries(deletions)) {
        if (value !== true || !checkSchema(projectIdSchema, key)) throw new HelmxError('invalid_project_record', `Invalid deletion marker '${key}'`, 500)
        assertCustomProject(key)
        // Admission was checked before persisting the marker. Optional activity
        // providers may still be waiting for their start hook during recovery.
        await finishDelete(key, members(key))
      }
      rebuild()
    }),
  })
  return store
}

export type ProjectStore = ReturnType<typeof createProjectStore>
