import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HelmxError, conversationResource, workspaceFileRef, workspaceBinding, workspaceRootRef,
  type PluginContextResolver, type ResourceRef,
} from '@helmx/protocol'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../src/notes/scope-contract.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID as provider } from '../src/projects.js'
import { DEFAULT_PROJECT_ID, type Project, type ProjectActivity, type ProjectMembership } from '../src/projects/contracts.js'
import type { CurrentProject, ProjectListResult } from '../src/projects/actions.js'
import type { ProjectMoveCandidates } from '../src/projects/conversation-catalog.js'
import { assertRejectsCode, deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

const project = (id: string) => ({ provider, kind: 'project', id })
const owner = { provider: 'test:documents', kind: 'library', id: 'research' }
const doc = { provider: owner.provider, kind: 'document', id: 'relative' }
const denied = { code: 'resource_forbidden' }
type Grant = [ResourceRef, 'Admin' | 'Editor' | 'Viewer' | 'None']

async function fixture(t: TestContext) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), {
    id: owner.provider, definePlugin(ctx) {
      ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
        assertBeforeCommit({ reference, conversationId }) {
          assert.equal(reference.id, doc.id)
          ctx.host.assertResourceAccess([doc, owner], 'read', conversationId)
        },
        async resolve() { return { content: 'Bound document text' } },
      })
    },
  }], { t })
  const { plugins, conversations } = kernel
  const invoke = <T = Project>(action: string, args: object, conversationId?: number) =>
    plugins.invokeAction(provider, action, args, { conversationId }) as Promise<T>
  const other = await invoke('create', { name: 'Secret project', instructions: 'Private instructions' })
  const cwd = join(dataDir, 'private-root')
  mkdirSync(cwd)
  const workspace = { id: 'hidden-default', kind: 'workspace', nodeId: 'local', cwd, name: 'Secret workspace' }
  const file = { id: 'readme', kind: 'file', nodeId: 'local', path: join(dataDir, 'readme.txt'), name: 'Public file' }
  const initial = await invoke('create', { name: 'Visible', defaultWorkspaceId: workspace.id, resources: [workspace, file,
    { id: 'link', kind: 'reference', name: 'Secret alias', reference: { ...project(other.id), label: other.name } },
    { id: 'document', kind: 'reference', name: 'Secret document', reference: { ...doc, label: 'Document' } },
  ] })
  const projectId = initial.id, scope = { pluginId: provider, id: projectId }
  const root = await conversations.createConversation({ scope, title: 'Visible root' })
  const child = await conversations.createConversation({ parentConversationId: root.id, title: 'Hidden child' })
  const hidden = await conversations.createConversation({ scope, title: 'Hidden root' })
  const peer = await conversations.createConversation({ scope: { ...scope, id: other.id }, title: 'Secret peer' })
  const act = <T = Project>(action: string, args: object = {}) => invoke<T>(action, args, root.id)
  const dir = join(dataDir, 'resource-access')
  const grant = (...grants: Grant[]) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
      id: `agent:${root.id}`, groups: [], grants: grants.map(([scope, role]) => ({ scope, role })),
    }] }))
  }
  const id = { projectId }
  return { kernel, invoke, act, grant, initial, id, other, root, child, hidden, peer, cwd,
    visible: project(projectId), secret: project(other.id), file: workspaceFileRef({ cwd: dataDir }, 'readme.txt'),
    workspace: workspaceRootRef(workspaceBinding(workspace)) }
}

test('项目目录按当前读取者过滤项目名称和默认工作区，恢复权限不改源文档', async t => {
  const { kernel: { plugins }, grant, root, visible, workspace, cwd } = await fixture(t)
  const read = () => plugins.withInvocation({ surface: 'run_action' }, root.id, () =>
    JSON.stringify(plugins.getPublicDoc(provider, 'directory').value))
  grant([visible, 'Viewer'])
  assert.match(read(), /Visible/)
  assert.doesNotMatch(read(), /Secret project|private-root/)
  grant([visible, 'Viewer'], [workspace, 'Viewer'])
  assert.ok(read().includes(JSON.stringify(cwd)))
  assert.match(JSON.stringify(plugins.getPublicDoc(provider, 'directory').value), /Secret project/)
})

test('管理查询按调用者逐项投影项目、资料和会话树，授权回收后不能通过摘要和候选命中', async t => {
  const { act, grant, id, root, child, hidden, peer, visible, secret, file, other } = await fixture(t)
  grant([visible, 'Viewer'], [file, 'Viewer'], [conversationResource(hidden.id), 'None'], [conversationResource(child.id), 'None'])
  const list = await act<ProjectListResult>('list', { includeActivity: true })
  assert.deepEqual(list.projects.map(p => p.id), [visible.id])
  const current = await act<CurrentProject>('current')
  assert.deepEqual(current.project, list.projects[0])
  assert.deepEqual(await act('get', id), current.project)
  assert.deepEqual(current.project.resources.map(r => r.id), ['readme'])
  assert.ok(!Object.hasOwn(current.project, 'defaultWorkspaceId'))
  assert.equal(list.summaries?.length, 1)
  assert.equal(list.summaries?.[0]?.count, 1)
  assert.equal(list.summaries?.[0]?.recent?.id, root.id)
  assert.doesNotMatch(JSON.stringify(list), /Hidden|Secret|private-root|hidden-default/)
  for (const action of ['activity', 'conversations']) {
    const result = await act<ProjectActivity>(action, { ...id, previewLimit: 3 })
    assert.deepEqual([result.total, result.conversationCount, result.items.map(item => item.conversation.id)], [1, 1, [root.id]])
    assert.doesNotMatch(JSON.stringify(result), /Hidden root|Hidden child/)
  }
  for (const action of ['get', 'activity', 'conversations', 'artifacts', 'move_candidates']) {
    await assert.rejects(act(action, { projectId: other.id }), denied)
  }
  await assert.rejects(act('current', { conversationId: peer.id }), denied)
  await assert.rejects(act('current', { conversationId: hidden.id }), denied)
  const candidates = () => act<ProjectMoveCandidates>('move_candidates', { ...id, q: 'Secret peer' })
  grant([visible, 'Admin'])
  assert.deepEqual(await candidates(), { items: [] })
  grant([visible, 'Admin'], [secret, 'Admin'])
  assert.deepEqual((await candidates()).items.map(c => c.id), [peer.id])
  grant([visible, 'Admin'], [secret, 'Admin'], [conversationResource(peer.id), 'None'])
  assert.deepEqual(await candidates(), { items: [] })
})

test('产物只统计可读会话，子会话撤权后不能按文件名或标题命中', async t => {
  const { kernel, act, grant, visible, id, root, child } = await fixture(t)
  for (const [conversation, name] of [[root, 'public.txt'], [child, 'private.txt']] as const) {
    await kernel.artifacts.writeUploaded(conversation.id, { name, bytes: Buffer.from(name) })
  }
  const artifacts = (q?: string) => act<{ total: number }>('artifacts', { ...id, q })
  grant([visible, 'Viewer'])
  assert.equal((await artifacts()).total, 2)
  grant([visible, 'Viewer'], [conversationResource(child.id), 'None'])
  assert.equal((await artifacts()).total, 1)
  assert.deepEqual(await artifacts('private.txt'), { total: 0, items: [] })
  assert.deepEqual(await artifacts('Hidden child'), { total: 0, items: [] })
})

test('受限写入仅修改指定字段，拒绝覆盖隐藏资料和默认项，既有会话配置保持不变', async t => {
  const { kernel, act, invoke, grant, id, root, visible, file, initial, cwd } = await fixture(t)
  grant([visible, 'Viewer'])
  await assert.rejects(act('update', { ...id, name: 'No' }), denied)
  await assert.rejects(act('create', { name: 'No' }), denied)
  grant([visible, 'Editor'], [file, 'Viewer'])
  const changed = await act('update', { ...id, description: 'Revised' })
  assert.deepEqual(changed.resources.map(r => r.id), ['readme'])
  assert.doesNotMatch(JSON.stringify(changed), /hidden-default|Secret|private-root/)
  for (const patch of [{ resources: changed.resources }, { resources: null }, { resources: [] }, { defaultWorkspaceId: null }]) {
    await assert.rejects(act('update', { ...id, ...patch }), denied)
  }
  for (const action of ['archive', 'restore', 'delete']) await assert.rejects(act(action, id), denied)
  grant([visible, 'Admin'])
  for (const action of ['archive', 'restore']) assert.deepEqual((await act(action, id)).resources, [])
  const full = await invoke('get', id)
  assert.equal(full.description, 'Revised')
  assert.deepEqual(full.resources, initial.resources)
  assert.equal(full.defaultWorkspaceId, 'hidden-default')
  assert.equal(kernel.conversations.getConversation(root.id).cwd, cwd)
})

test('移项和删除同时验证真实来源、目标和子会话，项目权限不能越过目标资源的拒绝', async t => {
  const { act, grant, id, root, child, visible, secret, invoke } = await fixture(t)
  const move = () => act<ProjectMembership>('move', { conversationId: root.id, fromProjectId: visible.id, projectId: secret.id })
  grant([visible, 'Admin'])
  await assert.rejects(move(), denied)
  await assert.rejects(act('delete', id), denied)
  grant([secret, 'Admin'], [visible, 'Admin'], [project(DEFAULT_PROJECT_ID), 'Admin'], [conversationResource(child.id), 'Viewer'])
  await assert.rejects(move(), denied)
  await assert.rejects(act('delete', id), denied)
  assert.equal((await act<CurrentProject>('current')).membershipGeneration, 1)
  grant([visible, 'Admin'], [secret, 'Admin'])
  assert.equal((await move()).projectId, secret.id)
  grant([visible, 'Admin'], [project(DEFAULT_PROJECT_ID), 'Admin'])
  assert.deepEqual(await act('delete', id), { deleted: true })
  await assertRejectsCode(() => invoke('get', id), 'project_not_found', 404)
  assert.equal((await invoke<CurrentProject>('current', { conversationId: root.id })).project.id, secret.id)
})

test('外部资料按提供方的实际归属链校验，管理视图与正文读取使用相同守卫', async t => {
  const { act, grant, visible, id } = await fixture(t)
  const read = () => act('read_resource', { ...id, resourceId: 'document' })
  grant([visible, 'Viewer'], [owner, 'Viewer'])
  assert.deepEqual((await act('get', id)).resources.map(r => r.id), ['document'])
  assert.match(JSON.stringify(await read()), /Bound document text/)
  grant([visible, 'Viewer'], [doc, 'Admin'], [owner, 'None'])
  assert.deepEqual((await act('get', id)).resources, [])
  await assert.rejects(read(), denied)
})

test('范围资料只同步核验绑定，读取期间改绑或撤权后不交付旧数据', async t => {
  const vault = { provider: 'test:scopes', kind: 'vault', id: 'original' }
  const doc = { provider: vault.provider, kind: 'note', id: 'spec' }
  let binding = vault, reads = 0, probes = 0
  let duringRead = () => {}
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), {
    id: vault.provider, definePlugin(ctx) {
      ctx.provide<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID, {
        savedVault: () => binding,
        resolveAccess: (_, path) => path === undefined ? [binding] : [doc, binding],
        async check() { probes++ },
        async read() { reads++; duringRead(); return { content: 'restricted text', truncated: false } },
      })
    },
  }], { t })
  const { plugins } = kernel
  const location = { kind: 'noteScope', bindingId: 'a'.repeat(32), id: 'sources', name: 'Secret folder', folder: 'private', vault: 'docs', nodeId: 'local', vaultPath: dataDir }
  const { id: projectId } = await plugins.invokeAction(provider, 'create', { name: 'Research', resources: [location] }) as Project
  const dir = join(dataDir, 'resource-access')
  mkdirSync(dir)
  const grant = (...scopes: ResourceRef[]) => writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
    id: 'user:owner', groups: [], grants: [project(projectId), ...scopes].map(scope => ({ scope, role: 'Editor' })),
  }] }))
  const get = () => plugins.invokeAction(provider, 'get', { projectId }, {}, { surface: 'http', intent: 'query' }) as Promise<Project>
  const read = (path?: string) => plugins.invokeAction(provider, 'read_resource', {
    projectId, resourceId: location.id, ...(path && { path }),
  }, {}, { surface: 'http', intent: 'query' })
  grant(doc)
  assert.deepEqual((await get()).resources, [])
  await assert.rejects(read(), denied)
  assert.deepEqual([reads, probes], [0, 1])
  assert.match(JSON.stringify(await read('private/spec.md')), /restricted text/)
  grant(vault)
  assert.deepEqual((await get()).resources, [location])
  assert.deepEqual([reads, probes], [1, 1])
  duringRead = () => { binding = { ...vault, id: 'replacement' } }
  await assert.rejects(read(), { code: 'resource_changed' })
  grant(binding)
  duringRead = () => grant()
  await assert.rejects(read(), denied)
  await assert.rejects(plugins.invokeAction(provider, 'update', { projectId, resources: [] }), denied)
  grant(binding)
  assert.deepEqual((await get()).resources, [location])
})

test('异步校验和写队列期间撤权均阻止保存', async t => {
  const { kernel, act, grant, id, visible, invoke, initial } = await fixture(t)
  const entered = deferred(), resume = deferred()
  grant([visible, 'Editor'])
  const original = kernel.profiles.get.bind(kernel.profiles)
  const spy = vi.spyOn(kernel.profiles, 'get').mockImplementationOnce(async profile => {
    entered.resolve()
    await resume.promise
    return original(profile)
  })
  t.onTestFinished(() => spy.mockRestore())
  const first = act('update', { ...id, defaultProfileId: 'assistant' })
  let second: Promise<Project>
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail('Profile validation did not run'))])
    second = act('update', { ...id, name: 'Queued' })
    grant([visible, 'Viewer'])
  } finally { resume.resolve() }
  for (const save of [first, second]) await assert.rejects(save, (error: unknown) => error instanceof HelmxError && error.code === 'resource_forbidden')
  assert.deepEqual(await invoke('get', id), initial)
})
