import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import {
  HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HELMX_SEARCH_CAPABILITY_ID, HelmxError, s, type ExternalAgentContextCapability,
  type HelmxPluginContext, type PluginSearchProvider,
} from '@helmx/protocol'
import { COLLABORATION_CAPABILITY_ID, COLLABORATION_PLUGIN_ID, type Collaboration } from '../src/collaboration/contracts.js'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, WORKFLOW_PLUGIN_ID, type ConversationActivityCapability } from '../src/contracts.js'
import { NOTES_SCOPE_CAPABILITY_ID, type NotesScopeReader } from '../src/notes/scope-contract.js'
import { VAULTS_OUTPUT_SCHEMA } from '../src/notes/contracts.js'
import { collectTrees } from '../src/collaboration/query-scope.js'
import { hasExecutions } from '../src/collaboration/activity.js'
import { registerProjectQueries } from '../src/projects/activity.js'
import { registerProjectContext } from '../src/projects/context.js'
import { PROJECTS_PLUGIN_ID, type Project, type ProjectActivity } from '../src/projects/contracts.js'
import { makeConversationSummary, makeProfile, openPluginHostHarness } from './helpers/plugin-test-env.js'

async function fixture(t: TestContext) {
  const project: Project = {
    id: 'p-1', name: 'Test <project>', instructions: 'Keep it simple', createdAt: 1, updatedAt: 1,
    resources: [
      { id: 'w', kind: 'workspace', name: 'Sources', nodeId: 'local', cwd: '/work' },
      { id: 'f', kind: 'file', name: 'Read me', nodeId: 'local', path: '/work/README.md' },
      { id: 'n', kind: 'reference', name: 'Design', reference: { provider: 'test:docs', kind: 'document', id: 'read', label: 'Design' } },
      { id: 'manual', kind: 'noteScope', name: 'Guides', vault: 'remote', folder: 'specs/A & B', vaultPath: '/private/root', nodeId: 'remote' },
      { id: 'us', kind: 'file', name: 'Other', nodeId: 'local', path: '/work-other/README.md' },
      { id: 'remote', kind: 'file', name: 'Elsewhere', nodeId: 'offline', path: '/work/README.md' },
    ],
  }
  const memberIds = [1, 2, 3]
  const store = {
    require: () => project, list: () => [project],
    members: (_projectId: string, rootId?: number) => memberIds.filter(id => rootId === undefined || id === rootId),
    resolve: (id: number) => id <= 5 ? project : undefined,
    membership: () => ({ projectId: project.id, joinedAt: 1, generation: 1 }),
  }
  let projects!: HelmxPluginContext
  const queries: unknown[] = []
  const seed = [1, 2, 3, 4, 5, 6].map((id) => makeConversationSummary({ id, cwd: '/work',
    ...(id === 4 ? { parentConversationId: 1 } : id === 5 ? { parentConversationId: 4, pendingAskCount: 1 } :
      id === 6 ? { forkedFrom: { conversationId: 1 }, status: 'working' as const } : {}),
  }))
  const h = await openPluginHostHarness(t, {
    seedConversations: seed, seedProfiles: [makeProfile({ restrictToCwd: true })],
    backend: { async searchConversations(_, options) { queries.push(options); return { hits: [{ conversationId: 5, entryId: 12, snippet: 'original' }], hasMore: false } } },
    plugins: [
      { id: COLLABORATION_PLUGIN_ID, definePlugin(ctx) {
        ctx.provide<Collaboration>(COLLABORATION_CAPABILITY_ID, {
          needsAttention: () => false,
          latest: () => undefined,
          pending: () => false,
        })
      } },
      { id: 'builtin:notes', name: 'Notes', definePlugin(ctx) {
        ctx.action({
          id: 'vaults', description: 'List vault bindings', inputSchema: s.object({}), outputSchema: VAULTS_OUTPUT_SCHEMA,
          idempotent: true, handler: () => ({ vaults: [{ id: 'remote', label: 'Remote', nodeId: 'remote', path: '/private/root',
            bindingId: 'a'.repeat(32), isDefault: false, online: true, exists: true }] }),
        })
        ctx.provide<NotesScopeReader>(NOTES_SCOPE_CAPABILITY_ID, {
          async check() { assert.fail('Building context must not probe the vault') },
          async read() { assert.fail('Building context must not read the vault') },
        })
      } },
      { id: WORKFLOW_PLUGIN_ID, name: 'Activity', definePlugin(ctx) {
        ctx.provide<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID, {
          activityDocs: [],
          active(ids) { return ids.has(2) ? [{ conversationId: 2, execution: { kind: 'workflow', id: 'r', title: 'Test', status: 'running' } }] : [] },
        })
      } },
      { id: PROJECTS_PLUGIN_ID, name: 'Projects', definePlugin(ctx) {
        projects = ctx
        registerProjectContext(ctx, { ...store, resolveMembership: store.membership })
        registerProjectQueries(ctx, store)
      } },
    ],
  })
  return { ...h, memberIds, project, queries, projects, invoke: (id: string, payload = {}, conversationId?: number) =>
    h.host.invokeAction(PROJECTS_PLUGIN_ID, id, { projectId: project.id, ...payload }, conversationId ? { conversationId } : {}) }
}

test('项目活动按执行血缘去重、真实审批优先、未安装的执行源显示不可用，普通分叉独立', async (t) => {
  const f = await fixture(t)
  const scan = vi.spyOn(f.backend, 'visitConversations'), read = vi.spyOn(f.backend, 'getConversation')
  const first = await f.invoke('activity', { limit: 2 }) as ProjectActivity
  assert.equal(scan.mock.calls.length, 1)
  assert.ok('parent' in scan.mock.calls[0]![0])
  assert.ok(!read.mock.calls.some(([id]) => id === 6))
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map((i) => [i.bucket, i.targetConversationId]), [['needs_attention', 5], ['running', 2]])
  assert.deepEqual(first.unavailable, ['builtin:swarm'])
  assert.equal(first.items[1]?.executions[0]?.id, 'r')
  const busy = (id: number) => hasExecutions(f.projects, collectTrees(f.projects, [id]).ids)
  assert.ok(busy(2))
  f.conversations.get(5)!.pendingAskCount = 0
  assert.ok(!busy(1))
  const last = await f.invoke('conversations', { offset: 2 }) as ProjectActivity
  assert.equal(last.items[0]!.bucket, 'idle')
  await f.host.disable(WORKFLOW_PLUGIN_ID)
  assert.equal(busy(2), false)
})

test('项目引用预览在状态分页前分别选择最新待处理和最近话题，详情可定位到后续页', async t => {
  const f = await fixture(t)
  for (let id = 10; id < 120; id++) {
    f.memberIds.push(id)
    f.conversations.set(id, makeConversationSummary({ id, updatedAt: 1000 + id, pendingAskCount: 1 }))
  }
  f.conversations.get(3)!.updatedAt = 5000
  const first = await f.invoke('activity') as ProjectActivity
  assert.equal(first.items.length, 100)
  assert.ok(!first.items.some(i => i.conversation.id === 3))
  const preview = await f.invoke('activity', { previewLimit: 3 }) as ProjectActivity
  assert.deepEqual(preview.items.map(i => i.conversation.id), [119, 118, 117, 2, 3])
  f.conversations.get(119)!.tags = ['helmx:archived']
  const last = await f.invoke('conversations', { offset: first.total - 1 }) as ProjectActivity
  assert.deepEqual(last.items.map(i => i.conversation.id), [119])
  const active = await f.invoke('activity', { previewLimit: 3 }) as ProjectActivity
  assert.deepEqual(active.items.map(i => i.conversation.id), [118, 117, 116, 2, 3])
  assert.equal(active.conversationCount, f.memberIds.length)
  assert.equal((await f.invoke('activity', { rootId: 119 }) as ProjectActivity).total, 1)
  const selected = await f.invoke('activity', { rootId: 3 }) as ProjectActivity
  assert.deepEqual(selected.items.map(i => i.conversation.id), [3])
  assert.deepEqual((await f.invoke('activity', { rootId: 6 }) as ProjectActivity).items, [])
})

test('搜索限定成员和实际后代，空项目不执行全局查询，命令面板可直达项目', async (t) => {
  const f = await fixture(t)
  await f.invoke('search', { q: 'original', limit: 4 })
  const opts = f.queries[0] as { conversationIds: number[]; limit: number }
  assert.deepEqual(opts.conversationIds.sort(), [1, 2, 3, 4, 5])
  assert.equal(opts.limit, 4)
  f.memberIds.length = 0
  assert.deepEqual(await f.invoke('search', { q: 'original' }), { hits: [], hasMore: false })
  assert.equal(f.queries.length, 1)
  const search = f.host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  const hits = await search.search({ query: 'sources', limit: 2 }, new AbortController().signal)
  assert.equal(hits[0]!.target, 'overview?scope=groups%3Abuiltin%3Aprojects%2Fdirectory%2Fp-1&fixed=1')
})

test('项目搜索在分页前排除拒绝的会话，撤权后不交付在途结果，策略异常显式报告', async t => {
  const f = await fixture(t)
  const denied = new Set(['2', '4'])
  vi.spyOn(f.backend.resourceAccess, 'assertAccess').mockImplementation((subject, chain) => {
    if (subject !== 'agent:1') return
    if (chain[0]?.kind === 'conversation' && denied.has(chain[0].id)) {
      assert.deepEqual(chain[1], { provider: PROJECTS_PLUGIN_ID, kind: 'project', id: f.project.id })
      throw new HelmxError('resource_forbidden', 'Denied', 403)
    }
  })
  const search = () => f.invoke('search', { q: 'original', limit: 1 }, 1)
  await search()
  const options = f.queries[0] as { conversationIds: number[]; limit: number }
  assert.deepEqual(options.conversationIds.sort(), [1, 3, 5])
  assert.equal(options.limit, 1)
  vi.spyOn(f.projects.host, 'searchConversations').mockImplementationOnce(async () => {
    denied.add('3')
    return { hits: [], hasMore: true }
  })
  await assert.rejects(search(), { code: 'resource_forbidden' })
  vi.spyOn(f.backend.resourceAccess, 'assertAccess').mockImplementation(() => { throw new HelmxError('config_corrupt', 'Broken policy', 500) })
  const provider = f.host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
  await assert.rejects(async () => provider.search({ query: 'Test', limit: 1 }, new AbortController().signal), { code: 'config_corrupt' })
})

test('原生与 ACP 动态读取项目说明，不自动加载资料；跨目录、离线和停用的资源均明确拒绝', async (t) => {
  const f = await fixture(t)
  const conversation = f.conversations.get(1)!
  const before = await f.host.runHook('before_turn', { conversation, messages: [], sections: [], inputs: [], tools: [] })
  assert.ok(before.action === 'transform')
  const text = before.value.sections[0]!.text
  assert.ok(text.includes('Keep it simple') && text.includes('Read me') && !text.includes('README.md'))
  assert.ok(!text.includes('run_action') && !text.includes('<project>'))
  const cap = f.host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)[0]!.impl
  f.project.instructions = 'Revised'
  const external = { conversation, nodeId: 'local', cwd: '/work', isTopLevel: true, readOnly: false, mcp: { connected: false, resolveActionTool: () => undefined } }
  const parts = await cap.buildContext(external)
  assert.equal(parts[0]!.scope, 'turn_constraint')
  assert.ok(parts[0]!.text.includes('Revised') && !parts[0]!.text.includes('run_action'))
  assert.deepEqual(await cap.buildContext({ ...external, conversation: f.conversations.get(6)! }), [])
  const mcp = { connected: true, resolveActionTool: (key: string) => key === 'builtin:projects.search'
    ? { kind: 'direct' as const, toolName: 'search_project' } : undefined }
  const suggestion = (await cap.buildContext({ ...external, mcp }))[0]!.text
  assert.match(suggestion, /search_project/)
  assert.match(suggestion, /search this project first/)
  assert.doesNotMatch((await cap.buildContext({ ...external, mcp, conversation: f.conversations.get(4)! }))[0]!.text, /search this project first/)
  const reader = { connected: true, resolveActionTool: (key: string) => key === 'builtin:projects.read_resource'
    ? { kind: 'direct' as const, toolName: 'inspect_resource' } : undefined }
  const scoped = (await cap.buildContext({ ...external, mcp: reader }))[0]!.text
  assert.match(scoped, /remote:\/specs\/A &amp; B/)
  assert.match(scoped, /inspect_resource.*query.*path/)
  assert.doesNotMatch(scoped, /private\/root/)
  await f.host.disable('builtin:notes')
  const unavailable = (await cap.buildContext({ ...external, mcp: reader }))[0]!.text
  assert.doesNotMatch(unavailable, /Guides|noteScope|remote:\/specs/)
  await assert.rejects(f.invoke('read_resource', { resourceId: 'manual' }, 1), { code: 'reference_provider_unavailable' })
  await assert.rejects(f.invoke('read_resource', { resourceId: 'f', query: 'name' }, 1), { code: 'validation_error' })
  await assert.rejects(f.invoke('read_resource', { resourceId: 'us' }, 1), { code: 'path_outside_workspace' })
  await assert.rejects(f.invoke('read_resource', { resourceId: 'remote' }, 1), { code: 'path_outside_workspace' })
  await assert.rejects(f.invoke('read_resource', { resourceId: 'remote' }), { code: 'node_offline' })
  await assert.rejects(f.invoke('read_resource', { resourceId: 'n' }, 1), { code: 'reference_provider_unavailable' })
})

test('项目成员使用相同的项目说明和按需查询工具', async t => {
  const f = await fixture(t)
  const native = async (id: number) => {
    const before = await f.host.runHook('before_turn', {
      conversation: f.conversations.get(id)!, messages: [], sections: [], inputs: [],
      tools: [{ name: 'run_action', description: 'Run an action', inputSchema: { type: 'object' }, execute: () => ({}) }],
    })
    assert.ok(before.action === 'transform')
    return before.value.sections[0]!.text
  }
  const initial = await native(1)
  assert.match(initial, /builtin:projects.activity/)
  assert.equal(await native(2), initial)
  assert.equal(await native(3), initial)
})

test('临时咨询及其子会话不参与项目检索和近期活动，待答和审批仍可定位', async t => {
  const f = await fixture(t)
  Object.assign(f.conversations.get(2)!, { ownedBy: 'helmx', tags: ['consult'], status: 'working' })
  f.conversations.set(7, makeConversationSummary({ id: 7, parentConversationId: 2 }))
  f.conversations.get(3)!.tags = ['consult']
  const preview = () => f.invoke('activity', { previewLimit: 2 }) as Promise<ProjectActivity>
  assert.deepEqual((await preview()).items.map(i => i.conversation.id), [1, 3])
  assert.equal((await f.invoke('conversations') as ProjectActivity).total, 2)
  for (const id of [2, 7]) {
    f.conversations.get(id)!.pendingAskCount = 1
    const pending = (await preview()).items.find(i => i.conversation.id === 2)
    assert.deepEqual([pending?.bucket, pending?.targetConversationId], ['needs_attention', id])
    f.conversations.get(id)!.pendingAskCount = 0
  }
  await f.invoke('search', { q: 'original' })
  assert.deepEqual((f.queries[0] as { conversationIds: number[] }).conversationIds.sort(), [1, 3, 4, 5])
})
