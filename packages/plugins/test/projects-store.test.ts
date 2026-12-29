import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { COMPOSER_TOOLBAR_SLOT, parseNavigationTarget, suggestResourceNames, type PluginActionContext, type PluginDefinition } from '@helmx/protocol'
import {
  PROJECT_CONTEXT_CAPABILITY_ID, PROJECT_DELETED_EVENT, PROJECT_DIRECTORY_DOC, PROJECT_MEMBERSHIP_DOC,
  PROJECTS_PLUGIN_ID as pluginId, PROJECT_QUERY_REVISION_DOC,
  type Project, type ProjectContextCapability, type ProjectDirectory, type ProjectMembership, type ProjectQueryRevision,
} from '../src/projects/contracts.js'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_SCOPE_CAPABILITY_ID, type Collaboration, type ScopeProvider } from '../src/collaboration/contracts.js'
import { createProjectsPlugin } from '../src/projects.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, WORKFLOW_RUNS_DOC, type ConversationActivityCapability } from '../src/contracts.js'
import { createProjectStore, type ProjectStore } from '../src/projects/store.js'
import type { ProjectListResult } from '../src/projects/actions.js'
import type { ProjectAttachCandidates } from '../src/projects/conversation-catalog.js'
import {
  MemoryKvStore, MemorySessionDocStore, assertRejectsCode, deferred, makeConversationSummary, makeProfile, openPluginHostHarness,
  type OpenPluginHostHarnessOptions,
} from './helpers/plugin-test-env.js'

const workspace = { kind: 'workspace', id: 'ws', name: 'Repo', cwd: '/repo', nodeId: 'local' }
const file = { kind: 'file', id: 'doc', name: 'Readme', path: 'D:\\repo\\README.md', nodeId: 'windows' }
const reference = { kind: 'reference', id: 'note', name: 'Plan', reference: { provider: 'builtin:notes', id: '1', label: 'Note' } }

async function setup(t: Parameters<typeof openPluginHostHarness>[0], options: OpenPluginHostHarnessOptions = {}) {
  let store!: ProjectStore
  const pending = new Set<number>()
  const busy = new Set<number>()
  const collaboration: PluginDefinition = {
    id: 'test:collaboration', definePlugin(ctx) {
      ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
        needsAttention: () => false,
        latest: () => undefined, instruction: () => undefined, tracking: () => undefined,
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
  const h = await openPluginHostHarness(t, {
    plugins: [plugin, collaboration], seedProfiles: [makeProfile()], deferServices: true,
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
  return { ...h, store, pending, busy, act, create, directory, membership }
}

for (const [count, oldBytes] of [[1_000, 58_108], [10_000, 580_108], [36_155, 2_097_098], [36_156, 2_097_156]] as const) {
  test(`a session-backed directory resolves selected IDs with ${count} historical memberships`, async t => {
    const sessionDocs = new MemorySessionDocStore()
    const group = { id: 'p'.repeat(36), label: 'Project' }
    const startId = 1_000_000_000_000_000
    const ids = Array.from({ length: count }, (_, i) => startId + i)
    for (const id of ids) sessionDocs.put(pluginId, PROJECT_MEMBERSHIP_DOC, id, JSON.stringify({ projectId: group.id, joinedAt: 1 }))
    const last = ids.at(-1)!
    const kv = new MemoryKvStore()
    kv.setParsed(pluginId, 'projects', group.id, { id: group.id, name: group.label, createdAt: 1, updatedAt: 1, resources: [] })
    const { host } = await openPluginHostHarness(t, { kv, sessionDocs, seedConversations: [makeConversationSummary({ id: last })],
      plugins: [createProjectsPlugin()], deferServices: true,
    })
    await host.start()
    const old = { revision: 1, groups: [group], byConversation: Object.fromEntries(ids.map(id => [id, group.id])) }
    assert.equal(Buffer.byteLength(JSON.stringify(old)), oldBytes)
    const published = host.listPublicDocs().find(doc => doc.pluginId === pluginId && doc.name === PROJECT_DIRECTORY_DOC)?.value
    assert.deepEqual(published, { revision: 1, groups: [group], membership: 'session' })
    assert.equal(Buffer.byteLength(JSON.stringify(published)), 112)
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
  const { host, conversations } = await openPluginHostHarness(t, { plugins: [createProjectsPlugin()], seedConversations })
  const invoke = (action: string, input: object) => host.invokeAction(pluginId, action, input)
  const { id: projectId } = await invoke('create', { name: 'Files', resources: [file] }) as Project
  for (const { id } of seedConversations) if (id !== 4) await invoke('attach', { projectId, conversationId: id })
  const lookup = () => invoke('file_conversation', { projectId, resourceId: file.id })
  assert.deepEqual(await lookup(), { conversationId: 1 })
  conversations.get(1)!.pinned = false
  assert.deepEqual(await lookup(), { conversationId: 2 })
  for (const conversationId of [1, 2]) await invoke('detach', { projectId, conversationId })
  assert.deepEqual(await lookup(), { conversationId: null })
})

test('the command palette opens the project create dialog, mobile New omits it, and standby keeps the project picker', async t => {
  const { host } = await openPluginHostHarness(t, { plugins: [createProjectsPlugin()] })
  const { ui } = host.getManifest(pluginId)
  const screen = ui.find(item => item.surface === 'screen')!.spec
  const command = ui.find(item => item.surface === 'commandPalette' && item.spec.id === 'create-project')
  assert.ok(command?.surface === 'commandPalette')
  assert.ok(typeof command.spec.target === 'string')
  assert.deepEqual(parseNavigationTarget(command.spec.target), { kind: 'screen', pluginId, screenId: screen.id, params: { dialog: 'create' } })
  assert.ok(!ui.some(item => item.surface === 'commandPalette' && item.spec.create === true))
  assert.ok(ui.some(item => item.surface === 'plugin.slot' && item.spec.target === COMPOSER_TOOLBAR_SLOT && item.spec.id === 'project-picker'))
  await host.disable(pluginId)
  assert.ok(!host.listUi().some(item => item.pluginId === pluginId))
})

test('projects actions are public, query safe and expose only the three context reads', async t => {
  const h = await setup(t)
  const actions = h.host.listActions().filter(a => a.pluginId === pluginId)
  assert.deepEqual(actions.map(a => a.id).sort(), ['archive', 'attach', 'create', 'current', 'delete', 'detach', 'get', 'list', 'restore', 'update'])
  for (const action of actions) {
    assert.equal(action.visibility, 'public')
    assert.equal(action.inputSchema.additionalProperties, false)
    assert.equal(action.outputSchema.additionalProperties, false)
    assert.equal(action.readOnly === true, ['list', 'get', 'current'].includes(action.id))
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
  assert.deepEqual(h.directory().groups, [{ id: project.id, label: 'Demo', profileId: 'assistant', nodeId: 'local', cwd: '/repo' }])
  const revision = h.directory().revision
  assert.deepEqual(provider.impl.get(project.id), project)
  assert.deepEqual(provider.impl.list(), [project])
  assert.deepEqual(await h.act('get', { projectId: project.id }), project)
  assert.deepEqual(await h.act('list', {}), { projects: [project] })
  assert.deepEqual(await h.act('current', {}, { conversationId: 1 }), { project: null, membership: null })
  assert.equal(h.directory().revision, revision)
  await assertRejectsCode(() => h.act('current', {}), 'validation_error')
  await h.host.disable(pluginId)
  assert.deepEqual(h.host.consumeCapability(PROJECT_CONTEXT_CAPABILITY_ID), [])
  assert.ok(!h.host.listActions().some(action => action.pluginId === pluginId))
  await h.host.enable(pluginId)
  assert.deepEqual(await h.act('get', { projectId: project.id }), project)
})

test('project list aggregates full member trees and attachment search returns bounded ordered pages', async t => {
  const h = await openPluginHostHarness(t, { plugins: [createProjectsPlugin()], seedConversations: [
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
  for (const conversationId of [1, 2, 3]) await invoke('attach', { ...scope, conversationId })
  h.conversations.get(4)!.pendingAskCount = 1
  Object.assign(h.conversations.get(1)!, { status: 'working', quiet: true })
  h.conversations.get(5)!.status = 'working'
  const { summaries } = await invoke<ProjectListResult>('list', { includeActivity: true })
  assert.deepEqual(summaries, [{ projectId: project.id, count: 2, running: 1,
    recent: { id: 1, updatedAt: 50, title: 'Recent topic' }, waiting: { id: 4, title: 'Review consultation' },
  }])
  h.conversations.get(5)!.status = 'error'
  assert.equal((await invoke<ProjectListResult>('list', { includeActivity: true })).summaries?.[0]?.running, 0)
  const first = await invoke<ProjectAttachCandidates>('attach_candidates', { ...scope, q: 'workspace/release' })
  assert.equal(first.items.length, 50)
  assert.deepEqual(first.items.map(c => c.id), Array.from({ length: 50 }, (_, i) => i + 10))
  assert.deepEqual(first.next, { id: 59, updatedAt: 60 })
  const last = await invoke<ProjectAttachCandidates>('attach_candidates', { ...scope, q: 'workspace/release', after: first.next })
  assert.deepEqual(last.items.map(c => c.id), [60])
  assert.equal(last.next, undefined)
  assert.deepEqual((await invoke<ProjectAttachCandidates>('attach_candidates', { ...scope, q: '#1 Recent' })).items, [])

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const revision = () => h.host.getPublicDoc(pluginId, PROJECT_QUERY_REVISION_DOC).value as ProjectQueryRevision
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(10)! })
    await vi.advanceTimersByTimeAsync(200)
    assert.equal(revision().revision, 0)
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(5)! })
    await h.dispatchEvent('conversation.upsert', { conversation: h.conversations.get(4)! })
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [project.id]: 1 })
    await h.dispatchEvent('conversation.deleted', { conversationId: 5 })
    await vi.advanceTimersByTimeAsync(200)
    assert.equal(revision().base, 2)
    assert.deepEqual(revision().byProject, {})
  } finally { vi.useRealTimers() }
})

test('既有后代的后台执行只刷新所属项目，重复投影、普通分叉和版本文档不触发刷新', async t => {
  const running = new Set<number>()
  const h = await openPluginHostHarness(t, {
    plugins: [{ id: WORKFLOW_PLUGIN_ID, definePlugin(ctx) {
      ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
        active: ids => [...running].filter(id => ids.has(id)).map(conversationId => ({
          conversationId, execution: { kind: 'workflow', id: String(conversationId), title: 'Test', status: 'running' },
        })),
      })
    } }, createProjectsPlugin()],
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2 }),
      makeConversationSummary({ id: 3, parentConversationId: 1 }), makeConversationSummary({ id: 4, forkedFrom: { conversationId: 1 } })],
  })
  const attach = async (conversationId: number) => {
    const { id } = await h.host.invokeAction(pluginId, 'create', { name: `P${conversationId}` }) as Project
    await h.host.invokeAction(pluginId, 'attach', { conversationId, projectId: id })
    return id
  }
  const first = await attach(1), second = await attach(2)
  const scan = vi.spyOn(h.backend, 'visitConversations')
  const revision = () => h.host.getPublicDoc(pluginId, PROJECT_QUERY_REVISION_DOC).value as ProjectQueryRevision
  const signal = (conversationId: number) => h.dispatchEvent('plugin.session_doc.updated', {
    doc: { pluginId: WORKFLOW_PLUGIN_ID, name: WORKFLOW_RUNS_DOC, conversationId, value: { runs: [] } },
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
    assert.equal(revision().revision, 1)
    running.delete(3)
    running.add(2)
    await signal(3)
    await signal(2)
    await vi.advanceTimersByTimeAsync(200)
    assert.deepEqual(revision().byProject, { [first]: 2, [second]: 2 })
    assert.equal(scan.mock.calls.length, 0)
  } finally { vi.useRealTimers() }
})

test('候选页按脱敏文字匹配，满页后只探测下一条命中，跨时间戳和同刻 ID 续读', async t => {
  const rows = Array.from({ length: 160 }, (_, i) => makeConversationSummary({
    id: i + 1, updatedAt: i < 49 ? 500 - i : i < 53 ? 300 : 200 - i, title: `hidden-${i}`,
  }))
  const seen: string[] = []
  const { host, backend } = await openPluginHostHarness(t, {
    plugins: [createProjectsPlugin()], seedConversations: rows,
    redact(text) {
      if (text.startsWith('hidden-')) seen.push(text)
      return text.replace('hidden-', 'masked-')
    },
  })
  const { id: projectId } = await host.invokeAction(pluginId, 'create', { name: 'Scope' }) as Project
  const page = (q: string, after?: ProjectAttachCandidates['next']) => host.invokeAction(pluginId, 'attach_candidates',
    { projectId, q, ...(after && { after }) }) as Promise<ProjectAttachCandidates>
  const list = vi.spyOn(backend, 'listConversations'), read = vi.spyOn(backend, 'getConversation')
  const first = await page('MASKED-')
  assert.deepEqual(first.items.map(c => c.id), rows.slice(0, 50).map(c => c.id))
  assert.deepEqual(first.next, { id: 50, updatedAt: 300 })
  assert.equal(seen.length, 53)
  seen.length = 0
  const second = await page('masked-', first.next)
  assert.deepEqual(second.items.map(c => c.id), rows.slice(50, 100).map(c => c.id))
  assert.equal(seen.length, 51)
  assert.deepEqual(await page('hidden-'), { items: [] })
  assert.deepEqual([list.mock.calls.length, read.mock.calls.length], [0, 0])
})

test('a queued project revision tolerates host disposal before the Projects service stops', async t => {
  const stopping = deferred<void>()
  const finish = deferred<void>()
  const h = await openPluginHostHarness(t, { plugins: [createProjectsPlugin(), {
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
  assert.deepEqual(h.store.list(), [])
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
  assert.deepEqual(h.directory().groups, [{ id: p.id, label: updated.name }])
  assert.deepEqual((await h.act('update', { projectId: p.id, resources: null })).resources, [])
})

test('only roots join, descendants resolve dynamically, independent forks and unrelated conversations remain separate', async t => {
  const h = await setup(t)
  const a = await h.create('A'), b = await h.create('B')
  const member = { projectId: a.id, conversationId: 1 }
  await assertRejectsCode(() => h.act('attach', { ...member, conversationId: 3 }), 'validation_error')
  const joined = await h.act<ProjectMembership>('attach', member)
  assert.deepEqual(h.membership(1), joined)
  assert.deepEqual(h.store.members(a.id), [1])
  assert.deepEqual(h.membership(4), null)
  assert.deepEqual(await h.act('current', { conversationId: 4 }), { project: a, membership: null })
  assert.deepEqual(await h.act('current', { conversationId: 1 }, { conversationId: 5 }), { project: a, membership: joined })
  await assertRejectsCode(() => h.act('current', { conversationId: 99 }), 'not_found', 404)
  assert.equal(h.store.resolve(5), undefined)
  assert.equal(h.store.resolve(99), undefined)
  assert.equal(h.membership(1)?.projectId, a.id)
  assert.deepEqual(await h.act('attach', member), joined)
  const move = { projectId: b.id, conversationId: 1 }
  await assertRejectsCode(() => h.act('attach', move), 'project_membership_conflict', 409)
  await assertRejectsCode(() => h.act('attach', { ...move, fromProjectId: 'stale' }), 'project_membership_conflict')
  await assertRejectsCode(() => h.act('attach', { ...move, conversationId: 2, fromProjectId: a.id }), 'project_membership_conflict')
  await h.act('attach', { ...move, fromProjectId: a.id })
  assert.equal(h.membership(1)?.projectId, b.id)
  assert.deepEqual(h.store.resolve(4), b)
  await assertRejectsCode(() => h.act('detach', member), 'project_membership_conflict')
  assert.deepEqual(await h.act('detach', move), { detached: true })
  assert.equal(h.store.resolve(4), undefined)
  assert.ok(!Object.hasOwn(h.directory(), 'byConversation'))
  await h.act('attach', { ...member, conversationId: 2 })
  assert.deepEqual(h.store.members(a.id), [2])
})

test('tree activity, approvals, coordination and external providers guard every removal', async t => {
  const h = await setup(t)
  const a = await h.create('A'), b = await h.create('B')
  const member = { projectId: a.id, conversationId: 1 }
  await h.act('attach', member)
  h.conversations.get(5)!.status = 'working'
  await assertRejectsCode(() => h.act('attach', { projectId: a.id, conversationId: 5 }), 'project_conversation_busy', 409)
  assert.equal(h.membership(5), null)
  const rejectChanges = async () => {
    await assertRejectsCode(() => h.act('attach', { fromProjectId: a.id, projectId: b.id, conversationId: 1 }), 'project_conversation_busy', 409)
    await assertRejectsCode(() => h.act('detach', member), 'project_conversation_busy', 409)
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
  h.conversations.get(5)!.status = 'working'
  await h.act('detach', member)
})

test('scope provider serializes peer membership and omits project knowledge from its placement data', async t => {
  const h = await setup(t)
  const p = await h.create('A')
  const entered = deferred(), release = deferred()
  const scope = h.host.consumeCapability<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID)[0]!.impl
  const dispatch = scope.exclusive(async () => {
    await scope.attach(p.id, 1)
    const outcome = await h.host.runHook('input', {
      conversationId: 1, input: { id: 'dispatch', text: 'go', origin: 'agent', createdAt: 1, meta: { [pluginId]: { scopeId: p.id } } },
    })
    assert.equal(outcome.action, 'transform')
    entered.resolve()
    await release.promise
    h.pending.add(1)
  })
  await entered.promise
  let detach: Promise<unknown>
  try {
    await assertRejectsCode(() => h.host.disable(pluginId, { force: true }), 'plugin_has_live_tasks', 409)
    detach = h.act('detach', { projectId: p.id, conversationId: 1 })
    assert.equal(scope.resolve(1)?.id, p.id)
  } finally { release.resolve(); await dispatch }
  await assertRejectsCode(() => detach, 'project_conversation_busy')
  const projection = scope.resolve(1)!
  assert.ok(!('instructions' in projection) && !('resources' in projection))
  await h.host.disable(pluginId, { force: true })
})

test('派工绑定已落盘而回执丢失，用户移出空会话后重启不能自动拉回，仍可手动加入', async t => {
  const h = await setup(t)
  const { id: projectId } = await h.create('A')
  const scope = h.host.consumeCapability<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID)[0]!.impl
  await scope.exclusive(() => scope.attach(projectId, 1))
  await h.host.disable('test:collaboration')
  const target = { projectId, conversationId: 1 }
  await h.act('detach', target)
  await h.host.dispose()
  const restarted = await setup(t, { kv: h.kv, sessionDocs: h.sessionDocs })
  const next = restarted.host.consumeCapability<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID)[0]!.impl
  await assertRejectsCode(() => next.exclusive(() => next.attach(projectId, 1)), 'dispatch_scope_changed')
  assert.equal(next.resolve(1), undefined)
  await restarted.act('attach', target)
  assert.equal(next.resolve(1)?.id, projectId)
})

test('first input accepts only a strict scope for the receiving root, stays idempotent and blocks stale, archived or conflicting scopes', async t => {
  const h = await setup(t)
  const a = await h.create('A'), b = await h.create('B')
  const input = (conversationId: number, scope: unknown) => h.host.runHook('input', {
    conversationId, input: { id: 'request', text: 'test', origin: 'human', createdAt: 1, meta: { [pluginId]: scope } },
  })
  const scope = { scopeId: a.id }
  for (const meta of [null, 'A', {}, { scopeId: 'invalid id' }, { scopeId: 'gone' }, { ...scope, conversationId: 2 }]) {
    assert.equal((await input(1, meta)).action, 'block')
  }
  assert.equal((await input(3, scope)).action, 'block')
  const existing = h.conversations.get(2)!
  existing.lastEntryId = 1
  assert.equal((await input(2, scope)).action, 'block')
  existing.lastEntryId = 0
  existing.completionSeq = 1
  assert.equal((await input(2, scope)).action, 'block')
  assert.ok(!Object.hasOwn(h.directory(), 'byConversation'))
  assert.equal((await input(1, scope)).action, 'transform')
  const before = h.directory()
  assert.equal((await input(1, { scopeId: b.id })).action, 'block')
  h.conversations.get(1)!.lastEntryId = 85
  assert.equal((await input(1, scope)).action, 'transform')
  assert.deepEqual(h.directory(), before)
  assert.equal(h.membership(1)?.projectId, a.id)
  const archived = await h.act('archive', { projectId: a.id })
  assert.ok(archived.archivedAt)
  assert.equal(h.directory().groups.find(g => g.id === a.id)?.archived, true)
  assert.deepEqual(h.store.resolve(3), archived)
  assert.deepEqual(await h.act('list', {}), { projects: [b] })
  assert.deepEqual(await h.act('list', { includeArchived: true }), { projects: h.store.list() })
  // Existing conversations may continue, but new drafts cannot join an archive.
  assert.equal((await input(1, scope)).action, 'transform')
  assert.equal((await input(1, { scopeId: null })).action, 'block')
  assert.equal((await input(5, { scopeId: null })).action, 'transform')
  assert.equal((await input(5, scope)).action, 'block')
  await assertRejectsCode(() => h.act('attach', { projectId: a.id, conversationId: 5 }), 'project_archived')
  const restored = await h.act('restore', { projectId: a.id })
  assert.equal(restored.archivedAt, undefined)
  assert.equal(h.membership(1)?.projectId, a.id)
})

test('conversation deletion refreshes the directory after cascade, project deletion removes only its own data and emits an ID', async t => {
  const h = await setup(t, { kv: new MemoryKvStore({ defaultListLimit: 1 }) })
  const a = await h.create('A'), b = await h.create('B')
  const target = { projectId: a.id, conversationId: 1 }
  await h.act('attach', target)
  await h.act('attach', { ...target, conversationId: 2 })
  await h.act('attach', { projectId: b.id, conversationId: 5 })
  assert.equal(h.directory().groups.length, 2)
  h.conversations.delete(1)
  h.sessionDocs.deleteConversation(1)
  await h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
  assert.deepEqual(h.store.members(a.id), [2])
  assert.deepEqual(h.store.members(b.id), [5])
  assert.deepEqual(await h.act('delete', { projectId: a.id }), { deleted: true })
  assert.deepEqual(h.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT), [{ type: PROJECT_DELETED_EVENT, payload: { projectId: a.id } }])
  assert.deepEqual(h.directory().groups.map(group => group.id), [b.id])
  assert.deepEqual(h.store.members(b.id), [5])
  assert.equal(h.membership(2), null)
  assert.equal(h.store.get(a.id), undefined)
  assert.deepEqual(h.store.list(), [b])
  assert.deepEqual(h.deletedConversations, [])
  assert.ok(h.conversations.has(2))
  await assertRejectsCode(() => h.act('get', { projectId: a.id }), 'project_not_found', 404)
})

test('reconcile retries interrupted project deletion and prunes stale memberships after downtime', async t => {
  const h = await setup(t, { backend: { emitEvent(type: string) { if (type === PROJECT_DELETED_EVENT) throw new Error('interrupted cleanup') } } })
  const a = await h.create('A'), b = await h.create('B')
  await h.act('attach', { projectId: a.id, conversationId: 1 })
  await h.act('attach', { projectId: b.id, conversationId: 2 })
  await assert.rejects(h.act('delete', { projectId: a.id }), /interrupted cleanup/)
  assert.equal(h.store.resolve(1), undefined)
  assert.equal(h.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT).length, 0)
  await h.host.disable(pluginId)
  const { kv, sessionDocs } = h
  sessionDocs.deleteConversation(2)
  sessionDocs.setParsed(pluginId, PROJECT_MEMBERSHIP_DOC, 5, { projectId: a.id, joinedAt: 1 })
  sessionDocs.setParsed(pluginId, PROJECT_MEMBERSHIP_DOC, 3, { projectId: b.id, joinedAt: 1 })
  const restarted = await setup(t, { kv, sessionDocs, seedConversations: [...h.conversations.values()].filter(c => c.id !== 2) })
  assert.deepEqual(restarted.emittedEvents.filter(e => e.type === PROJECT_DELETED_EVENT).map(e => e.payload), [{ projectId: a.id }])
  assert.equal(restarted.membership(5), null)
  assert.equal(restarted.membership(3), null)
  assert.deepEqual(restarted.directory().groups, [{ id: b.id, label: 'B' }])
  await restarted.host.disable(pluginId)
  const next = await setup(t, { kv, sessionDocs })
  assert.ok(!next.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
})

test('project disappears from all reads while its deletion event is pending', async t => {
  const entered = deferred(), finish = deferred()
  const h = await setup(t, { backend: { async emitEvent(type: string) {
    if (type === PROJECT_DELETED_EVENT) { entered.resolve(); await finish.promise }
  } } })
  const { id } = await h.create('Temporary')
  await h.act('attach', { projectId: id, conversationId: 1 })
  const deletion = h.act('delete', { projectId: id })
  await entered.promise
  try {
    assert.equal(h.store.get(id), undefined)
    assert.equal(h.store.resolve(1), undefined)
    assert.equal(h.membership(1), null)
    assert.deepEqual(h.directory().groups, [])
    assert.ok(!Object.hasOwn(h.directory(), 'byConversation'))
    assert.deepEqual(await h.act('list', { includeArchived: true }), { projects: [] })
    assert.ok(!h.emittedEvents.some(e => e.type === PROJECT_DELETED_EVENT))
  } finally {
    finish.resolve()
  }
  await deletion
  assert.equal(h.store.get(id), undefined)
})
