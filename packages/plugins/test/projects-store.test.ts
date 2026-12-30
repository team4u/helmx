import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { COMPOSER_TOOLBAR_SLOT, CONVERSATION_INITIALIZER_CAPABILITY_ID, HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, type PluginContextResolver, type ConversationInitializerCapability, parseNavigationTarget, suggestResourceNames, type PluginActionContext, type PluginDefinition } from '@helmx/protocol'
import {
  DEFAULT_PROJECT_ID, PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC,
  PROJECTS_PLUGIN_ID as pluginId, PROJECT_QUERY_REVISION_DOC,
  type Project, type ProjectContextCapability, type ProjectDirectory, type ProjectMembership, type ProjectQueryRevision,
} from '../src/projects/contracts.js'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_SCOPE_CAPABILITY_ID, type Collaboration, type ScopeProvider } from '../src/collaboration/contracts.js'
import { createProjectsPlugin } from '../src/projects.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { createProjectStore, type ProjectStore } from '../src/projects/store.js'
import type { ProjectListResult } from '../src/projects/actions.js'
import type { ProjectMoveCandidates } from '../src/projects/conversation-catalog.js'
import {
  MemoryKvStore, MemorySessionDocStore, assertRejectsCode, deferred, makeConversationSummary, makeProfile, openPluginHostHarness,
  type OpenPluginHostHarnessOptions,
} from './helpers/plugin-test-env.js'

const workspace = { kind: 'workspace', id: 'ws', name: 'Repo', cwd: '/repo', nodeId: 'local' }
const file = { kind: 'file', id: 'doc', name: 'Readme', path: 'D:\\repo\\README.md', nodeId: 'windows' }
const reference = { kind: 'reference', id: 'note', name: 'Plan', reference: { provider: 'test:documents', kind: 'document', id: '1', label: 'Note' } }

const fromDefault = { fromProjectId: DEFAULT_PROJECT_ID }
const personal = { id: DEFAULT_PROJECT_ID, label: '个人空间' }

function withMemberships(t: Parameters<typeof openPluginHostHarness>[0], options: OpenPluginHostHarnessOptions) {
  const sessionDocs = options.sessionDocs ?? new MemorySessionDocStore()
  if (!options.sessionDocs) {
    for (const c of options.seedConversations ?? []) {
      if (c.parentConversationId === undefined) sessionDocs.setParsed(pluginId, PROJECT_MEMBERSHIP_DOC, c.id, { projectId: DEFAULT_PROJECT_ID, joinedAt: 1, generation: 1 })
    }
  }
  return openPluginHostHarness(t, { ...options, sessionDocs })
}

async function setup(t: Parameters<typeof openPluginHostHarness>[0], options: OpenPluginHostHarnessOptions = {}) {
  let store!: ProjectStore
  const pending = new Set<number>()
  const busy = new Set<number>()
  const collaboration: PluginDefinition = {
    id: 'test:collaboration', definePlugin(ctx) {
      ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
        needsAttention: () => false,
        latest: () => undefined,
        pending: id => pending.has(id),
      })
    },
  }
  const plugin: PluginDefinition = {
    id: pluginId,
    definePlugin(ctx) {
      store = createProjectStore(ctx, { busy: ids => [...ids].some(id => busy.has(id)) })
    },
  }
  const h = await withMemberships(t, {
    plugins: [plugin, collaboration, { id: 'test:documents', definePlugin(ctx) {
      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        async resolve() { assert.fail('Listing project references must not read document bodies') },
      })
    } }], seedProfiles: [makeProfile()], deferServices: true,
    seedConversations: [
      makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2, ownedBy: 'helmx' }),
      makeConversationSummary({ id: 3, parentConversationId: 1 }), makeConversationSummary({ id: 4, parentConversationId: 3, ownedBy: 'helmx' }),
      makeConversationSummary({ id: 5, forkedFrom: { conversationId: 1 } }),
    ], ...options,
  })
  await h.host.start()
  await h.host.reconcile()
  const act = <T = Project>(action: string, input: unknown, context?: PluginActionContext) => h.host.invokeAction(pluginId, action, input, context) as Promise<T>
  const create = (name: string) => act('create', { name })
  const directory = () => h.host.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory
  const membership = (id: number) => h.host.getPublicSessionDoc(pluginId, PROJECT_MEMBERSHIP_DOC, id).value as ProjectMembership | null
  const initializer = h.host.consumeCapability<ConversationInitializerCapability>(CONVERSATION_INITIALIZER_CAPABILITY_ID)[0]!.impl
  return { ...h, store, pending, busy, act, create, directory, membership, initializer }
}

for (const [count, oldBytes] of [[1_000, 58_108], [10_000, 580_108], [36_155, 2_097_098], [36_156, 2_097_156]] as const) {
  test(`a session-backed directory resolves selected IDs with ${count} historical memberships`, async t => {
    const sessionDocs = new MemorySessionDocStore()
    const group = { id: 'p'.repeat(36), label: 'Project' }
    const startId = 1_000_000_000_000_000
    const ids = Array.from({ length: count }, (_, i) => startId + i)
    for (const id of ids) sessionDocs.put(pluginId, PROJECT_MEMBERSHIP_DOC, id, JSON.stringify({ projectId: group.id, joinedAt: 1, generation: 1 }))
    const last = ids.at(-1)!
    const kv = new MemoryKvStore()
    kv.setParsed(pluginId, 'projects', group.id, { id: group.id, name: group.label, createdAt: 1, updatedAt: 1, resources: [] })
    const { host } = await withMemberships(t, { kv, sessionDocs, seedConversations: ids.map(id => makeConversationSummary({ id })),
      plugins: [createProjectsPlugin()], deferServices: true,
    })
    await host.start()
    const old = { revision: 1, groups: [group], byConversation: Object.fromEntries(ids.map(id => [id, group.id])) }
    assert.equal(Buffer.byteLength(JSON.stringify(old)), oldBytes)
    const published = host.listPublicDocs().find(doc => doc.pluginId === pluginId && doc.name === PROJECT_DIRECTORY_DOC)?.value
    assert.deepEqual(published, { revision: 1, defaultGroupId: DEFAULT_PROJECT_ID, groups: [personal, group], membership: 'session' })
    assert.ok(Buffer.byteLength(JSON.stringify(published)) < 256)
    assert.deepEqual(host.readConversationGroupMemberships(pluginId, PROJECT_DIRECTORY_DOC, [last]), {
      items: [{ conversationId: last, status: 'known', groupId: group.id }],
    })
  })
}

test('file lookup chooses across all same-node project members in pinned and update order', async t => {
  const seedConversations = [
    makeConversationSummary({ id: 1, nodeId: file.nodeId, updatedAt: 10, pinned: true }),
    makeConversationSummary({ id: 2, nodeId: file.nodeId, updatedAt: 20, ownedBy: 'helmx' }),
    makeConversationSummary({ id: 3, nodeId: 'local', updatedAt: 99, pinned: true }),
    makeConversationSummary({ id: 4, nodeId: file.nodeId, updatedAt: 99, pinned: true }),
    ...Array.from({ length: 51 }, (_, i) => makeConversationSummary({ id: 5 + i, nodeId: file.nodeId, updatedAt: 100 + i, ownedBy: 'helmx', tags: ['consult'] })),
  ]
  const { host, conversations } = await withMemberships(t, { plugins: [createProjectsPlugin()], seedConversations })
  const invoke = (action: string, input: object) => host.invokeAction(pluginId, action, input)
  const { id: projectId } = await invoke('create', { name: 'Files', resources: [file] }) as Project
  for (const { id } of seedConversations) if (id !== 4) await invoke('move', { ...fromDefault, projectId, conversationId: id })
  const lookup = () => invoke('file_conversation', { projectId, resourceId: file.id })
  assert.deepEqual(await lookup(), { conversationId: 1 })
  conversations.get(1)!.pinned = false
  assert.deepEqual(await lookup(), { conversationId: 2 })
  for (const conversationId of [1, 2]) await invoke('move', { fromProjectId: projectId, projectId: DEFAULT_PROJECT_ID, conversationId })
  assert.deepEqual(await lookup(), { conversationId: null })
})

test('the command palette opens the project create dialog, mobile New omits it, and standby keeps the project picker', async t => {
  const { host } = await withMemberships(t, { plugins: [createProjectsPlugin()] })
  const { ui } = host.getManifest(pluginId)
  const screen = ui.find(item => item.surface === 'screen')!.spec
  const command = ui.find(item => item.surface === 'commandPalette' && item.spec.id === 'create-project')
  assert.ok(command?.surface === 'commandPalette')
  assert.ok(typeof command.spec.target === 'string')
  assert.deepEqual(parseNavigationTarget(command.spec.target), { kind: 'screen', pluginId, screenId: screen.id, params: { dialog: 'create' } })
  assert.ok(!ui.some(item => item.surface === 'commandPalette' && item.spec.create === true))
  assert.ok(ui.some(item => item.surface === 'plugin.slot' && item.spec.target === COMPOSER_TOOLBAR_SLOT && item.spec.id === 'project-picker'))
})

test('projects actions are public, query safe and expose only the three context reads', async t => {
  const h = await setup(t)
  const actions = h.host.listActions().filter(a => a.pluginId === pluginId)
  assert.deepEqual(actions.map(a => a.id).sort(), ['archive', 'create', 'current', 'delete', 'get', 'list', 'move', 'move_candidates', 'restore', 'update'])
  for (const action of actions) {
    assert.equal(action.visibility, 'public')
    assert.equal(action.inputSchema.additionalProperties, false)
    assert.equal(action.outputSchema.additionalProperties, false)
    assert.equal(action.readOnly === true, ['list', 'get', 'current', 'move_candidates'].includes(action.id))
    assert.equal(action.idempotent === true, action.readOnly === true)
  }
  const [provider] = h.host.consumeCapability<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)
  assert.ok(provider)
  assert.deepEqual(Object.keys(provider.impl).sort(), ['get', 'list', 'resolve'])
  const project = await h.act('create', {
    name: '  Demo ', description: 'Info', instructions: 'Review', defaultProfileId: 'assistant', defaultWorkspaceId: 'ws', resources: [workspace, file, reference],
  })
  assert.equal(project.name, 'Demo')
  assert.deepEqual(project.resources, [workspace, file, reference])
  assert.deepEqual(h.directory().groups.find(g => g.id === project.id), { id: project.id, label: 'Demo', profileId: 'assistant', nodeId: 'local', cwd: '/repo' })
  const revision = h.directory().revision
  assert.deepEqual(provider.impl.get(project.id), project)
  const home = h.store.require(DEFAULT_PROJECT_ID)
  assert.deepEqual(new Set(provider.impl.list()), new Set([project, home]))
  assert.deepEqual(await h.act('get', { projectId: project.id }), project)
  assert.deepEqual(await h.act('list', {}), { projects: provider.impl.list() })
  assert.deepEqual(await h.act('current', {}, { conversationId: 1 }), { project: home, membership: h.membership(1), membershipGeneration: 1 })
  assert.equal(h.directory().revision, revision)
  await assertRejectsCode(() => h.act('current', {}), 'validation_error')
})

test('project list aggregates full member trees and move candidate search returns bounded ordered pages', async t => {
  const h = await withMemberships(t, { plugins: [createProjectsPlugin()], seedConversations: [
    makeConversationSummary({ id: 1, updatedAt: 50, title: 'Recent topic' }),
    makeConversationSummary({ id: 2, updatedAt: 80, tags: ['helmx:archived'] }),
    makeConversationSummary({ id: 3, updatedAt: 90, ownedBy: 'helmx', tags: ['consult'] }),
    makeConversationSummary({ id: 4, parentConversationId: 3, updatedAt: 100, title: 'Review consultation' }),
    makeConversationSummary({ id: 5, parentConversationId: 1, updatedAt: 200 }),
    ...Array.from({ length: 51 }, (_, i) => makeConversationSummary({ id: 10 + i, cwd: '/workspace/release', updatedAt: 60 })),
  ] })
  const invoke = <T>(action: string, input: object) => h.host.invokeAction(pluginId, action, input) as Promise<T>
  const project = await invoke<Project>('create', { name: 'Release' })
  const scope = { projectId: project.id }
  for (const conversationId of [1, 2, 3]) await invoke('move', { ...fromDefault, ...scope, conversationId })
  h.conversations.get(4)!.pendingAskCount = 1
  Object.assign(h.conversations.get(1)!, { status: 'working', quiet: true })
  h.conversations.get(5)!.status = 'working'
  const { summaries } = await invoke<ProjectListResult>('list', { includeActivity: true })
  assert.equal(summaries?.find(s => s.projectId === DEFAULT_PROJECT_ID)?.count, 51)
  assert.deepEqual(summaries?.find(s => s.projectId === project.id), { projectId: project.id, count: 3, running: 1,
    recent: { id: 1, updatedAt: 50, title: 'Recent topic' }, waiting: { id: 4, title: 'Review consultation' },
  })
  h.conversations.get(5)!.status = 'error'
  assert.equal((await invoke<ProjectListResult>('list', { includeActivity: true })).summaries?.find(s => s.projectId === project.id)?.running, 0)
  const first = await invoke<ProjectMoveCandidates>('move_candidates', { ...scope, q: 'workspace/release' })
  assert.equal(first.items.length, 50)
  assert.ok(first.items.every(c => c.projectId === DEFAULT_PROJECT_ID))
  assert.deepEqual(first.items.map(c => c.id), Array.from({ length: 50 }, (_, i) => i + 10))
  assert.deepEqual(first.next, { id: 59, updatedAt: 60 })
  const last = await invoke<ProjectMoveCandidates>('move_candidates', { ...scope, q: 'workspace/release', after: first.next })
  assert.deepEqual(last.items.map(c => c.id), [60])
  assert.equal(last.next, undefined)
  assert.deepEqual((await invoke<ProjectMoveCandidates>('move_candidates', { ...scope, q: '#1 Recent' })).items, [])

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const revision = () => h.host.getPublicDoc(pluginId, PROJECT_QUERY_REVISION_DOC).value as ProjectQueryRevision
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(10)! })
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [DEFAULT_PROJECT_ID]: 1 })
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(5)! })
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(4)! })
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [DEFAULT_PROJECT_ID]: 1, [project.id]: 2 })
    await h.dispatchEvent('conversation.deleted', { conversationId: 5 })
    await vi.advanceTimersByTimeAsync(200)
    assert.equal(revision().base, 3)
    assert.deepEqual(revision().byProject, {})
  } finally { vi.useRealTimers() }
})

test('既有后代的后台执行只刷新所属项目，普通分叉独立刷新，重复投影和版本文档不触发刷新', async t => {
  const running = new Set<number>()
  const h = await withMemberships(t, {
    plugins: [{ id: 'test:execution', definePlugin(ctx) {
      ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        activityDocs: ['jobs'],
        active: ids => [...running].filter(id => ids.has(id)).map(conversationId => ({
          conversationId, execution: { kind: 'workflow', id: String(conversationId), title: 'Test', status: 'running' },
        })),
      })
    } }, createProjectsPlugin()],
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2 }),
      makeConversationSummary({ id: 3, parentConversationId: 1 }), makeConversationSummary({ id: 4, forkedFrom: { conversationId: 1 } })],
  })
  const move = async (conversationId: number) => {
    const { id } = await h.host.invokeAction(pluginId, 'create', { name: `P${conversationId}` }) as Project
    await h.host.invokeAction(pluginId, 'move', { ...fromDefault, conversationId, projectId: id })
    return id
  }
  const first = await move(1), second = await move(2)
  const scan = vi.spyOn(h.backend, 'visitConversations')
  const revision = () => h.host.getPublicDoc(pluginId, PROJECT_QUERY_REVISION_DOC).value as ProjectQueryRevision
  const signal = (conversationId: number) => h.dispatchEvent('plugin.session_doc.updated', {
    doc: { pluginId: 'test:execution', name: 'jobs', conversationId, value: { runs: [] } },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    running.add(3)
    await signal(3)
    await signal(1)
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [first]: 1 })
    running.add(4)
    await signal(4)
    await signal(3)
    await h.dispatchEvent('plugin.doc.updated', { doc: h.host.getPublicDoc(pluginId, PROJECT_QUERY_REVISION_DOC) })
    await vi.advanceTimersByTimeAsync(400)
    assert.deepEqual(revision().byProject, { [first]: 1, [DEFAULT_PROJECT_ID]: 2 })
    running.delete(3)
    running.add(2)
    await signal(3)
    await signal(2)
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [first]: 3, [second]: 3, [DEFAULT_PROJECT_ID]: 2 })
    assert.equal(scan.mock.calls.length, 0)
  } finally { vi.useRealTimers() }
})

test('候选页按脱敏文字匹配，满页后只探测下一条命中，跨时间戳和同刻 ID 续读', async t => {
  const rows = Array.from({ length: 160 }, (_, i) => makeConversationSummary({
    id: i + 1, updatedAt: i < 49 ? 500 - i : i < 53 ? 300 : 200 - i, title: `hidden-${i}`,
  }))
  const seen: string[] = []
  const { host, backend } = await withMemberships(t, {
    plugins: [createProjectsPlugin()], seedConversations: rows,
    redact(text) {
      if (text.startsWith('hidden-')) seen.push(text)
      return text.replace('hidden-', 'masked-')
    },
  })
  const { id: projectId } = await host.invokeAction(pluginId, 'create', { name: 'Scope' }) as Project
  const page = (q: string, after?: ProjectMoveCandidates['next']) => host.invokeAction(pluginId, 'move_candidates',
    { projectId, q, ...(after && { after }) }) as Promise<ProjectMoveCandidates>
  const list = vi.spyOn(backend, 'listConversations')
  const first = await page('MASKED-')
  assert.deepEqual(first.items.map(c => c.id), rows.slice(0, 50).map(c => c.id))
  assert.deepEqual(first.next, { id: 50, updatedAt: 300 })
  assert.equal(seen.length, 53)
  seen.length = 0
  const second = await page('masked-', first.next)
  assert.deepEqual(second.items.map(c => c.id), rows.slice(50, 100).map(c => c.id))
  assert.equal(seen.length, 51)
  assert.deepEqual(await page('hidden-'), { items: [] })
  assert.equal(list.mock.calls.length, 0)
})

test('a queued project revision tolerates host disposal before the Projects service stops', async t => {
  const stopping = deferred<void>()
  const finish = deferred<void>()
  const h = await withMemberships(t, { plugins: [createProjectsPlugin(), {
    id: 'test:slow-stop', dependencies: [pluginId], definePlugin(ctx) {
      ctx.service({ id: 'stop', start() {}, async stop() { stopping.resolve(); await finish.promise } })
    },
  }] })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let closing: Promise<void> | undefined
  try {
    await h.dispatchEvent('conversation.deleted', { conversationId: 1 })
    closing = h.host.dispose()
    await stopping.promise
    await vi.advanceTimersByTimeAsync(200)
  } finally {
    finish.resolve()
    await closing
    vi.useRealTimers()
  }
})

test('invalid project records fail validation and are left intact', async t => {
  const h = await setup(t)
  const project = await h.create('Existing')
  const target = { projectId: project.id }
  for (const invalid of [{ id: 'another-project' }, { description: 42 }, { resources: undefined }, { resources: [{ ...workspace, cwd: 42 }] }, { extra: true }]) {
    const value = { ...project, ...invalid }
    h.kv.setParsed(pluginId, 'projects', project.id, value)
    await assertRejectsCode(() => h.act('get', target), 'invalid_project_record', 500, /Invalid project record/)
    await assertRejectsCode(() => h.act('update', { ...target, description: 'New', resources: [] }), 'invalid_project_record', 500)
    assert.deepEqual(h.kv.getParsed(pluginId, 'projects', project.id), JSON.parse(JSON.stringify(value)))
  }
})

test('batch display names respect normalized project uniqueness and leave room for suffixes', async t => {
  const h = await setup(t)
  const long = '长'.repeat(120)
  const names = suggestResourceNames(['Résumé', 'résumé (2)', long], ['Re\u0301sume\u0301', `${long} A`, `${long} B`])
  assert.deepEqual(names, ['Re\u0301sume\u0301 (3)', `${long.slice(0, 116)} (2)`, `${long.slice(0, 116)} (3)`])
  const resources = ['Résumé', 'résumé (2)', long, ...names].map((name, i) => ({ ...reference, id: String(i), name }))
  const created = await h.act('create', { name: 'Notes', resources })
  assert.deepEqual(created.resources, resources)
})

test('projects validate names, resource identities, paths, references and workspace links before persisting', async t => {
  const h = await setup(t)
  for (const input of [
    { name: ' ' }, { name: 'bad\nname' }, { name: 'A', id: 'owned' }, { name: 'A', instructions: null },
    { name: 'A', defaultWorkspaceId: file.id, resources: [file] }, { name: 'A', resources: [workspace, { ...file, id: workspace.id }] },
    { name: 'A', resources: [workspace, { ...file, name: '  REPO  ' }] },
    ...[
      { ...file, id: 'bad/key' }, { ...file, name: '  ' }, { ...workspace, cwd: '../local' }, { ...workspace, nodeId: 'bad key' },
      { ...file, path: '/etc/../file' }, { ...file, path: '/invalid\u0000path' }, { ...workspace, cwd: 'C:relative' },
      { ...reference, reference: { ...reference.reference, id: '  ' } }, { ...reference, reference: { ...reference.reference, target: 'bad\nvalue' } },
      { ...workspace, path: '/bad' }, { ...file, kind: 'url' },
    ].map(resource => ({ name: 'A', resources: [resource] })),
  ]) await assertRejectsCode(() => h.act('create', input), 'validation_error', 400)
  await assertRejectsCode(() => h.act('create', { name: 'A', defaultProfileId: 'unknown' }), 'profile_not_found', 404)
  assert.deepEqual(h.store.list(), [h.store.require(DEFAULT_PROJECT_ID)])
  const first = await h.create('A')
  await assertRejectsCode(() => h.create(' a '), 'project_name_conflict', 409)
  const second = await h.create('B')
  await assertRejectsCode(() => h.act('update', { projectId: second.id, name: first.name }), 'project_name_conflict', 409)
  assert.deepEqual(h.store.get(second.id), second)
})

test('projects serialize edits, enforce monotonic updatedAt and validate the full merged state on replacement and null clearing', async t => {
  const h = await setup(t)
  const p = await h.act('create', { name: 'P', defaultWorkspaceId: 'ws', defaultProfileId: 'assistant', resources: [workspace], instructions: 'I', description: 'D' })
  const patch = { projectId: p.id, expectedUpdatedAt: p.updatedAt }
  await assertRejectsCode(() => h.act('update', { ...patch, resources: [file] }), 'validation_error')
  assert.deepEqual(h.store.get(p.id), p)
  const edits = await Promise.allSettled(['A', 'B'].map(name => h.act('update', { ...patch, name })))
  assert.equal(edits.filter(e => e.status === 'fulfilled').length, 1)
  assert.equal(edits.find(e => e.status === 'rejected')?.reason.code, 'project_conflict')
  const updated = h.store.require(p.id)
  assert.ok(updated.updatedAt > p.updatedAt)
  assert.deepEqual(updated.resources, [workspace])
  const cleared = await h.act('update', {
    projectId: p.id, resources: [file], defaultWorkspaceId: null, defaultProfileId: null, instructions: null, description: null,
  })
  assert.deepEqual(cleared, { id: p.id, name: updated.name, resources: [file], createdAt: p.createdAt, updatedAt: cleared.updatedAt })
  assert.deepEqual(h.directory().groups, [{ id: p.id, label: updated.name }, personal])
  assert.deepEqual((await h.act('update', { projectId: p.id, resources: null })).resources, [])
})

test('initializer is synchronous before service startup and only publishes a revision after commit', async t => {
  const h = await openPluginHostHarness(t, { plugins: [createProjectsPlugin()], deferServices: true })
  const initializer = h.host.consumeCapability<ConversationInitializerCapability>(CONVERSATION_INITIALIZER_CAPABILITY_ID)[0]!.impl
  assert.equal(initializer.defaultGroupId, 'personal')
  const first = initializer.resolve({ init: {} })
  assert.equal(first.membership.name, PROJECT_MEMBERSHIP_DOC)
  assert.equal(first.membership.value.projectId, DEFAULT_PROJECT_ID)
  const settle = first.reserve(1)
  assert.equal(h.sessionDocs.size, 0)
  h.conversations.set(1, makeConversationSummary({ id: 1 }))
  h.sessionDocs.setParsed(pluginId, first.membership.name, 1, first.membership.value)
  const revision = () => (h.host.getPublicDoc(pluginId, PROJECT_DIRECTORY_DOC).value as ProjectDirectory).revision
  const before = revision()
  settle(true)
  assert.equal(revision(), before + 1)
  assert.equal(h.sessionDocs.writes.length, 1)
  await h.host.start()
})

test('defaults, explicit locations and workspace selection are rechecked at registration', async t => {
  const h = await setup(t)
  const { resolve } = h.initializer
  const target = { projectId: DEFAULT_PROJECT_ID }
  assert.deepEqual(h.directory().groups, [personal])
  for (const action of ['archive', 'delete']) await assertRejectsCode(() => h.act(action, target), 'default_project_protected', 409)
  const original = resolve({ init: {} })
  const remote = { ...workspace, id: 'server', name: 'Server', nodeId: 'server', cwd: '/opt/repo' }
  await h.act('update', { ...target, name: 'Home', defaultProfileId: 'assistant', resources: [workspace, remote, file], defaultWorkspaceId: remote.id })
  assert.throws(() => original.reserve(6), { code: 'project_conflict' })
  const defaults = resolve({ init: {} })
  assert.deepEqual([defaults.profileId, defaults.nodeId, defaults.cwd], ['assistant', 'server', '/opt/repo'])
  const local = resolve({ init: { workspaceId: workspace.id, profileId: 'other' } })
  assert.deepEqual([local.profileId, local.nodeId, local.cwd], ['other', 'local', '/repo'])
  assert.equal(resolve({ init: { nodeId: 'other' } }).cwd, undefined)
  assert.equal(resolve({ init: { cwd: '/other' } }).nodeId, undefined)
  for (const init of [{ workspaceId: file.id }, { workspaceId: 'missing' }, { workspaceId: workspace.id, cwd: '/path' },
    { workspaceId: workspace.id, nodeId: 'local' }, { scope: { pluginId: 'elsewhere', id: 'personal' } }]) {
    assert.throws(() => resolve({ init }), { code: 'validation_error' })
  }
  assert.throws(() => resolve({ init: { scope: { pluginId, id: 'unknown' } } }), { code: 'project_not_found' })
  const { id } = await h.create('B')
  const scope = { pluginId, id }
  assert.throws(() => resolve({ init: { scope, workspaceId: workspace.id } }), { code: 'validation_error' })
  const selection = resolve({ init: { scope } })
  assert.equal(selection.membership.value.projectId, id)
  await h.act('archive', { projectId: id })
  assert.throws(() => selection.reserve(6), { code: 'project_archived' })
  await assertRejectsCode(() => h.act('move', { ...fromDefault, projectId: id, conversationId: 1 }), 'project_archived')
  await h.host.dispose()
  const restarted = await setup(t, { kv: h.kv, sessionDocs: h.sessionDocs })
  assert.equal(restarted.initializer.resolve({ init: {} }).cwd, remote.cwd)
  assert.equal(restarted.store.require(DEFAULT_PROJECT_ID).name, 'Home')
})

test('fork initialization follows execution ancestry, preserves source placement and rejects concurrent moves', async t => {
  const h = await setup(t)
  const { id } = await h.act('create', { name: 'A', defaultProfileId: 'assistant', defaultWorkspaceId: 'ws', resources: [workspace] })
  const fork = () => h.initializer.resolve({ init: {}, sourceConversationId: 4 })
  const initial = fork()
  await h.act('move', { ...fromDefault, projectId: id, conversationId: 1 })
  assert.throws(() => initial.reserve(6), { code: 'project_membership_conflict' })
  const next = fork()
  assert.equal(next.membership.value.projectId, id)
  assert.deepEqual([next.profileId, next.nodeId, next.cwd], [undefined, undefined, undefined])
  await h.act('archive', { projectId: id })
  assert.equal(h.store.resolve(4)?.id, id)
  assert.throws(() => next.reserve(6), { code: 'project_archived' })
  assert.throws(fork, { code: 'project_archived' })
  await h.act('restore', { projectId: id })
  const settleFork = fork().reserve(6)
  const settleCreate = h.initializer.resolve({ init: { scope: { pluginId, id } } }).reserve(7)
  const move = () => h.act('move', { fromProjectId: id, projectId: DEFAULT_PROJECT_ID, conversationId: 1 })
  const remove = () => h.act('delete', { projectId: id })
  const before = h.directory().revision
  await assertRejectsCode(move, 'project_conversation_busy', 409)
  await assertRejectsCode(() => h.act('archive', { projectId: id }), 'project_conversation_busy', 409)
  settleFork(false)
  assert.equal(h.directory().revision, before)
  await move()
  assert.throws(() => initial.reserve(8), { code: 'project_membership_conflict' })
  await assertRejectsCode(remove, 'project_conversation_busy', 409)
  settleCreate(false)
  await remove()
})

test('only roots move, descendants resolve dynamically, independent forks and unrelated conversations remain separate', async t => {
  const h = await setup(t)
  const a = await h.create('A'), b = await h.create('B')
  const member = { ...fromDefault, projectId: a.id, conversationId: 1 }
  await assertRejectsCode(() => h.act('move', { ...member, conversationId: 3 }), 'validation_error')
  const joined = await h.act<ProjectMembership>('move', member)
  assert.deepEqual(h.membership(1), joined)
  assert.deepEqual(h.store.members(a.id), [1])
  assert.deepEqual(h.membership(4), null)
  assert.equal(joined.generation, 2)
  assert.deepEqual(await h.act('current', { conversationId: 4 }), { project: a, membership: null, membershipGeneration: 2 })
  assert.deepEqual(await h.act('current', { conversationId: 1 }, { conversationId: 5 }), { project: a, membership: joined, membershipGeneration: 2 })
  await assertRejectsCode(() => h.act('current', { conversationId: 99 }), 'not_found', 404)
  assert.equal(h.store.resolve(5)?.id, DEFAULT_PROJECT_ID)
  assert.equal(h.store.resolve(99), undefined)
  assert.equal(h.membership(1)?.projectId, a.id)
  await assertRejectsCode(() => h.act('move', member), 'project_membership_conflict')
  const move = { projectId: b.id, conversationId: 1 }
  await assertRejectsCode(() => h.act('move', move), 'validation_error', 400)
  await assertRejectsCode(() => h.act('move', { ...move, fromProjectId: 'stale' }), 'project_membership_conflict')
  await assertRejectsCode(() => h.act('move', { ...move, conversationId: 2, fromProjectId: a.id }), 'project_membership_conflict')
  await h.act('move', { ...move, fromProjectId: a.id })
  assert.equal(h.membership(1)?.projectId, b.id)
  assert.deepEqual(h.store.resolve(4), b)
  await h.act('move', { ...move, fromProjectId: b.id, projectId: DEFAULT_PROJECT_ID })
  assert.equal(h.store.resolve(4)?.id, DEFAULT_PROJECT_ID)
  assert.ok(!Object.hasOwn(h.directory(), 'byConversation'))
  await h.act('move', { ...member, conversationId: 2 })
  assert.deepEqual(h.store.members(a.id), [2])
})

test('tree activity, approvals, coordination and external providers guard every removal', async t => {
  const queued = new Set<number>()
  const h = await setup(t, { backend: { isConversationBusy: id => queued.has(id) } })
  const a = await h.create('A'), b = await h.create('B')
  const member = { projectId: a.id, conversationId: 1 }
  await h.act('move', { ...member, ...fromDefault })
  h.conversations.get(5)!.status = 'working'
  await assertRejectsCode(() => h.act('move', { ...fromDefault, projectId: a.id, conversationId: 5 }), 'project_conversation_busy', 409)
  assert.equal(h.membership(5)?.projectId, DEFAULT_PROJECT_ID)
  const rejectChanges = async () => {
    await assertRejectsCode(() => h.act('move', { fromProjectId: a.id, projectId: b.id, conversationId: 1 }), 'project_conversation_busy', 409)
    await assertRejectsCode(() => h.act('delete', { projectId: a.id }), 'project_conversation_busy', 409)
    assert.deepEqual(h.store.members(a.id), [1])
  }
  const root = h.conversations.get(1)!, child = h.conversations.get(4)!
  root.status = 'working'
  await rejectChanges()
  root.status = 'done'
  child.status = 'blocked'
  await rejectChanges()
  child.status = 'idle'
  child.pendingAskCount = 1
  await rejectChanges()
  child.pendingAskCount = 0
  h.pending.add(1)
  await rejectChanges()
  h.pending.clear()
  h.busy.add(4)
  await rejectChanges()
  h.busy.clear()
  queued.add(4)
  await rejectChanges()
  queued.clear()
  await h.act('move', { fromProjectId: a.id, projectId: b.id, conversationId: 1 })
})

test('scope provider serializes peer membership and omits project knowledge from its placement data', async t => {
  const h = await setup(t)
  const p = await h.create('A')
  const entered = deferred(), release = deferred()
  const scope = h.host.consumeCapability<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID)[0]!.impl
  assert.equal(scope.defaultScopeId, DEFAULT_PROJECT_ID)
  await h.act('move', { ...fromDefault, projectId: p.id, conversationId: 1 })
  const dispatch = scope.exclusive(async () => {
    entered.resolve()
    await release.promise
    h.pending.add(1)
  })
  await entered.promise
  let move: Promise<unknown>
  try {
    move = h.act('move', { fromProjectId: p.id, projectId: DEFAULT_PROJECT_ID, conversationId: 1 })
    assert.equal(scope.resolve(1)?.id, p.id)
  } finally { release.resolve(); await dispatch }
  await assertRejectsCode(() => move, 'project_conversation_busy')
  const projection = scope.resolve(1)!
  assert.ok(!('instructions' in projection) && !('resources' in projection))
})

test('conversation deletion refreshes the directory after cascade, project deletion removes only its own data and emits an ID', async t => {
  const h = await setup(t, { kv: new MemoryKvStore({ defaultListLimit: 1 }) })
  const a = await h.create('A'), b = await h.create('B')
  const target = { ...fromDefault, projectId: a.id, conversationId: 1 }
  await h.act('move', target)
  await h.act('move', { ...target, conversationId: 2 })
  await h.act('move', { ...fromDefault, projectId: b.id, conversationId: 5 })
  assert.equal(h.directory().groups.length, 3)
  h.conversations.delete(1)
  h.sessionDocs.deleteConversation(1)
  await h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
  assert.deepEqual(h.store.members(a.id), [2])
  assert.deepEqual(h.store.members(b.id), [5])
  assert.deepEqual(await h.act('delete', { projectId: a.id }), { deleted: true })
  assert.deepEqual(h.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT), [{ type: PROJECT_DELETED_EVENT, payload: { projectId: a.id } }])
  assert.deepEqual(new Set(h.directory().groups.map(group => group.id)), new Set([b.id, DEFAULT_PROJECT_ID]))
  assert.deepEqual(h.store.members(b.id), [5])
  assert.equal(h.membership(2)?.projectId, DEFAULT_PROJECT_ID)
  assert.equal(h.store.get(a.id), undefined)
  assert.deepEqual(new Set(h.store.list()), new Set([b, h.store.require(DEFAULT_PROJECT_ID)]))
  assert.deepEqual(h.deletedConversations, [])
  assert.ok(h.conversations.has(2))
  await assertRejectsCode(() => h.act('get', { projectId: a.id }), 'project_not_found', 404)
})

test('an interrupted transfer keeps remaining members resolvable and blocked until start completes it', async t => {
  const h = await setup(t)
  const { id } = await h.create('Interrupted')
  for (const conversationId of [1, 2]) await h.act('move', { ...fromDefault, projectId: id, conversationId })
  const init = { scope: { pluginId, id } }
  const pending = h.initializer.resolve({ init })
  const put = h.sessionDocs.put.bind(h.sessionDocs)
  const failure = vi.spyOn(h.sessionDocs, 'put').mockImplementation((owner, name, cid, json) => {
    if (cid === 2) throw new Error('interrupted transfer')
    put(owner, name, cid, json)
  })
  await assert.rejects(h.act('delete', { projectId: id }), /interrupted transfer/)
  failure.mockRestore()
  assert.equal(h.store.resolve(4)?.id, DEFAULT_PROJECT_ID)
  const transferred = h.membership(1)
  assert.equal(h.store.resolve(2)?.id, id)
  assert.throws(() => pending.reserve(6), { code: 'project_deleting' })
  assert.throws(() => h.initializer.resolve({ init }), { code: 'project_deleting' })
  assert.throws(() => h.initializer.resolve({ init: {}, sourceConversationId: 2 }), { code: 'project_deleting' })
  await assertRejectsCode(() => h.act('move', { ...fromDefault, projectId: id, conversationId: 5 }), 'project_deleting')
  const input = { id: 'request', text: 'test', origin: 'human', createdAt: 1 } as const
  assert.equal((await h.host.runHook('input', { conversationId: 2, input })).action, 'block')
  await assertRejectsCode(() => h.host.runHookAround('agent_spawn', { parentConversationId: 2, prompt: 'test' }, async () => 'started'), 'project_deleting')
  assert.ok(!h.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
  await h.host.dispose()
  const restarted = await setup(t, { kv: h.kv, sessionDocs: h.sessionDocs })
  assert.deepEqual(restarted.membership(1), transferred)
  assert.equal(restarted.membership(2)?.projectId, DEFAULT_PROJECT_ID)
  assert.equal(restarted.store.get(id), undefined)
  assert.ok(restarted.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
})

test('startup diagnoses missing, invalid, dangling and child memberships without repairing them', async t => {
  const valid = { projectId: DEFAULT_PROJECT_ID, joinedAt: 1, generation: 1 }
  for (const record of [undefined, { projectId: DEFAULT_PROJECT_ID, joinedAt: 1 }, { ...valid, generation: 0 }, { ...valid, projectId: 'missing' }, valid]) {
    const sessionDocs = new MemorySessionDocStore()
    if (record) sessionDocs.setParsed(pluginId, PROJECT_MEMBERSHIP_DOC, 1, record)
    if (record === valid) sessionDocs.setParsed(pluginId, PROJECT_MEMBERSHIP_DOC, 3, valid)
    const writes = sessionDocs.writes.length
    const h = await openPluginHostHarness(t, { plugins: [createProjectsPlugin()], deferServices: true, sessionDocs,
      seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 3, parentConversationId: 1 })],
    })
    await assertRejectsCode(() => h.host.start(), 'invalid_project_membership', 500, /#(1|3)/)
    assert.equal(sessionDocs.writes.length, writes)
    assert.equal(sessionDocs.size, writes)
  }
})

test('start retries interrupted deletion notifications until acknowledged', async t => {
  const h = await setup(t, { backend: { emitEvent(type: string) { if (type === PROJECT_DELETED_EVENT) throw new Error('interrupted cleanup') } } })
  const a = await h.create('A'), b = await h.create('B')
  await h.act('move', { ...fromDefault, projectId: a.id, conversationId: 1 })
  await h.act('move', { ...fromDefault, projectId: b.id, conversationId: 2 })
  await assert.rejects(h.act('delete', { projectId: a.id }), /interrupted cleanup/)
  assert.equal(h.store.resolve(1)?.id, DEFAULT_PROJECT_ID)
  assert.equal(h.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT).length, 0)
  await h.host.dispose()
  const { kv, sessionDocs } = h
  const restarted = await setup(t, { kv, sessionDocs })
  assert.deepEqual(restarted.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT).map(e => e.payload), [{ projectId: a.id }])
  assert.equal(restarted.store.resolve(4)?.id, DEFAULT_PROJECT_ID)
  assert.equal(restarted.store.resolve(2)?.id, b.id)
  await restarted.host.dispose()
  const next = await setup(t, { kv, sessionDocs })
  assert.ok(!next.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
})

test('project disappears from all reads while its deletion event is pending', async t => {
  const entered = deferred(), finish = deferred()
  const h = await setup(t, { backend: { async emitEvent(type: string) {
    if (type === PROJECT_DELETED_EVENT) { entered.resolve(); await finish.promise }
  } } })
  const { id } = await h.create('Temporary')
  await h.act('move', { ...fromDefault, projectId: id, conversationId: 1 })
  const deletion = h.act('delete', { projectId: id })
  await entered.promise
  try {
    assert.equal(h.store.get(id), undefined)
    assert.equal(h.store.resolve(1)?.id, DEFAULT_PROJECT_ID)
    assert.equal(h.membership(1)?.projectId, DEFAULT_PROJECT_ID)
    assert.deepEqual(h.directory().groups, [personal])
    assert.ok(!Object.hasOwn(h.directory(), 'byConversation'))
    assert.deepEqual(await h.act('list', { includeArchived: true }), { projects: [h.store.require(DEFAULT_PROJECT_ID)] })
    assert.ok(!h.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
  } finally {
    finish.resolve()
  }
  await deletion
  assert.equal(h.store.get(id), undefined)
})
