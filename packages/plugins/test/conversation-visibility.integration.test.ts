import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import {
  conversationResource, s, type ConversationGrepResponse, type ConversationListPage, type ConversationSearchResponse,
  type ConversationTreeQueryResult, type HelmxHostApi, type PluginDefinition, type ReceiptRead, type ResourceRef,
} from '@helmx/protocol'
import { test, vi } from 'vitest'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { pruneIsolatedRuns } from '../src/triggers/delivery.js'
import { TRIGGER_ISOLATED_TAG, triggerSourceTag } from '../src/triggers/contracts.js'
import { openMinimalRuntime, type CleanupRegistrar } from './helpers/plugin-test-env.js'
import { META } from './helpers/workflow-dsl-harness.js'
import { inspectRun } from './helpers/workflow-recovery-harness.js'

async function setup(t: CleanupRegistrar, ...plugins: PluginDefinition[]) {
  let host!: HelmxHostApi
  const pluginId = 'test:inventory'
  const { kernel, dataDir, faux } = await openMinimalRuntime([
    createProjectsPlugin(), ...plugins, { id: pluginId, definePlugin(ctx) {
      host = ctx.host
      ctx.service({ id: 'inventory', start() {}, stop() {}, inUse() {
        const items: { kind: string; id: string; label: string }[] = []
        ctx.host.visitConversations({ tag: 'held', visit(c) { items.push({ kind: 'held', id: String(c.id), label: 'held' }) } })
        return items
      } })
    } },
  ], { t })
  const project = async (name: string) => (await kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name }) as { id: string }).id
  const allowed = await project('Visible directory'), denied = await project('Private directory')
  const create = (title: string, id: string, tags: string[] = []) => kernel.conversations.createConversation({
    title, tags, scope: { pluginId: PROJECTS_PLUGIN_ID, id },
  })
  const first = await create('scope first', allowed)
  const last = await create('scope last', allowed)
  const hidden = await create('scope private', denied, ['held'])
  const child = await kernel.conversations.createConversation({ parentConversationId: first.id, title: 'scope hidden child' })
  const caller = `agent:${first.id}`
  const projectRef: ResourceRef = { provider: PROJECTS_PLUGIN_ID, kind: 'project', id: allowed }
  const directory = join(dataDir, 'resource-access')
  const grant = (id: string, refs: ResourceRef[]) => ({ id, groups: [], grants: refs.map(scope => ({ scope, role: 'Viewer' })) })
  const restrict = (refs: ResourceRef[], pluginRefs?: ResourceRef[]) => {
    const agent = grant(caller, refs)
    agent.grants.push({ scope: conversationResource(child.id), role: 'None' })
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      agent, ...(pluginRefs ? [grant(`plugin:${pluginId}`, pluginRefs)] : []),
    ] }))
  }
  const handle = createHubHandler(kernel)
  const token = kernel.processTokenForScope({ nodeId: 'local', conversationId: first.id })
  const request = async <T>(path: string, body?: object) => {
    const response = await handle(new Request(`http://hub/api/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    }))
    const value = await response.json() as T
    assert.equal(response.status, 200, `${path}: ${JSON.stringify(value)}`)
    return value
  }
  const action = <T>(name: string, input: object) => request<T>(`actions/core:conversations/${name}`, { input })
  const asAgent = <T>(run: () => T) => kernel.plugins.withInvocation({ surface: 'run_action' }, first.id, run)
  return { host, pluginId, kernel, first, last, hidden, child, restrict, projectRef, request, action, asAgent, faux, allowed, denied }
}

test('工作流默认可读的列表仅绑定返回页，随后撤权、恢复和移项均复核历史交付', async t => {
  const { kernel, first, last, restrict, projectRef, allowed, denied } = await setup(t, createWorkflowPlugin())
  const input = { conversationIds: [first.id, last.id], sort: 'id', limit: 1 }
  const script = `${META('inventory')}return (await action('core:conversations.list', ${JSON.stringify(input)})).conversations[0].title`
  const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: first.id, script, wait: true }) as { run: { id: string } }
  const inspect = () => inspectRun(kernel, run.id)
  const blocked = async () => {
    const summary = await inspect()
    assert.equal(summary.errorCode, 'workflow_delivery_failed')
    assert.equal(summary.result, undefined)
    assert.equal(summary.nodes?.[0]?.output, undefined)
    assert.ok(!JSON.stringify(summary).includes(last.title))
  }
  assert.equal((await inspect()).result, last.title)
  const runRef = { provider: 'builtin:workflow', kind: 'run', id: run.id }
  restrict([runRef, conversationResource(last.id)])
  assert.equal((await inspect()).result, last.title)
  restrict([runRef, conversationResource(first.id)])
  await blocked()
  restrict([runRef, projectRef])
  assert.equal((await inspect()).result, last.title)
  const move = (fromProjectId: string, projectId: string) => kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'move', {
    conversationId: last.id, fromProjectId, projectId,
  })
  await move(allowed, denied)
  await move(denied, allowed)
  await blocked()
})

async function setupJournal(t: CleanupRegistrar, ...plugins: PluginDefinition[]) {
  let journal!: HelmxHostApi
  const env = await setup(t, ...plugins, {
    id: 'builtin:journal', definePlugin(ctx) { journal = ctx.host },
  })
  const { first } = env
  const recorded = async (action: string, input: object, plugin = 'core:conversations') => {
    let reads!: readonly ReceiptRead[]
    const result = await journal.invokeAction(plugin, action, input, {
      conversationId: first.id, async onCommitted(_, sources) { reads = sources },
    })
    const sources = reads.filter(read => read.chain[0]?.kind === 'conversation')
    for (const source of sources) {
      assert.ok(source.subjects.includes(`agent:${first.id}`))
      assert.ok(source.subjects.includes('plugin:builtin:journal'))
    }
    return { result, sources, ids: sources.map(source => Number(source.chain[0]!.id)).sort((a, b) => a - b) }
  }
  return { ...env, recorded }
}

test('Host 列表和提前停止的遍历只记录交付给插件的行和父子边', async t => {
  const { first, child, hidden, recorded } = await setupJournal(t, {
    id: 'test:reader', definePlugin(ctx) {
      ctx.action({ id: 'scan', description: 'Read the first matching conversation',
        inputSchema: s.object({ mode: s.string() }), outputSchema: s.object({}),
        handler: ({ mode }: { mode: string }) => {
          if (mode === 'list') ctx.host.listConversations({ level: 'top', limit: 1 })
          else if (mode === 'visit') ctx.host.visitConversations({ level: 'top', visit: () => false })
          else ctx.host.visitConversations({ parent: () => false })
          return {}
        },
      })
    },
  })
  for (const mode of ['list', 'visit', 'parent']) {
    const { ids, sources } = await recorded('scan', { mode }, 'test:reader')
    assert.deepEqual(ids, mode === 'parent' ? [first.id, child.id] : [hidden.id])
    assert.ok(sources.every(source => source.subjects.includes('plugin:test:reader')))
  }
})

test('树缓存命中后按卡片、祖先和选择行记录来源，过滤掉的会话不进回执', async t => {
  const { first, child, kernel, recorded, restrict, projectRef } = await setupJournal(t)
  const filter = { q: `#${child.id}`, source: 'all' as const }
  const tree = await kernel.queryConversationTrees(filter)
  const page = await recorded('query', filter)
  assert.deepEqual(page.ids, [first.id, child.id])
  for (const read of page.sources) {
    assert.deepEqual(read.chain[1], projectRef)
    assert.deepEqual(read.membership, { root: first.id, generation: 1 })
  }
  const selection = await recorded('query', { ...filter, groupKey: tree.page!.groupKey, selectionOnly: true })
  assert.deepEqual(selection.ids, [child.id])
  restrict([projectRef])
  assert.deepEqual((await recorded('query', filter)).ids, [])
})

test('列表、FTS 和 grep 只记录当前页，默认授权和显式点授权均可追溯', async t => {
  const { first, last, hidden, kernel, faux, recorded, restrict } = await setupJournal(t)
  for (const conv of [first, last]) {
    faux.setResponses([fauxAssistantMessage('done')])
    await kernel.conversations.submitInput(conv.id, `receiptword ${conv.id}`)
    await kernel.conversations.waitForIdle(conv.id)
  }
  const conversationIds = [last.id, first.id, hidden.id]
  const hits = async () => {
    const page = await recorded('search', { q: 'receiptword', limit: 1, maxPerConversation: 1 })
    const result = page.result as ConversationSearchResponse
    assert.ok(result.hasMore)
    assert.deepEqual(page.ids, [result.hits[0]!.conversationId])
    assert.deepEqual((await recorded('grep', { pattern: 'receiptword', conversationIds, limit: 1 })).ids, [last.id])
    assert.deepEqual((await recorded('list', { conversationIds, sort: 'id', limit: 1 })).ids, [hidden.id])
  }
  await hits()
  restrict(conversationIds.map(conversationResource))
  await hits()
})

test('回执绑定列表中的分叉来源，来源删除后不再投影失效引用', async t => {
  const { last, kernel, faux, recorded } = await setupJournal(t)
  faux.setResponses([fauxAssistantMessage('done')])
  await kernel.conversations.submitInput(last.id, 'fork seed')
  await kernel.conversations.waitForIdle(last.id)
  const fork = await kernel.conversations.forkConversation(last.id)
  const list = () => recorded('list', { conversationIds: [fork.id] })
  assert.deepEqual((await list()).ids, [last.id, fork.id])
  await kernel.conversations.deleteConversation(last.id)
  const { ids, result } = await list()
  assert.deepEqual(ids, [fork.id])
  assert.equal((result as ConversationListPage).conversations[0]?.forkedFrom, undefined)
})

test('HTTP、Action 和 Host 在分页前过滤会话，树缓存隔离主体、撤权与移项', async t => {
  const { host, kernel, first, last, hidden, child, restrict, projectRef, request, action, asAgent, allowed, denied } = await setup(t)
  const filter = { q: 'scope', source: 'all' as const, groupBy: 'node', limit: 1 }
  restrict([projectRef])
  const all = await kernel.queryConversationTrees(filter)
  assert.equal(all.counts.all, 4)
  const tree = await request<ConversationTreeQueryResult>('conversations/query', filter)
  assert.equal(tree.counts.all, 2)
  assert.equal(tree.groups[0]?.count, 2)
  assert.equal(tree.options?.sources.human, 2)
  assert.doesNotMatch(JSON.stringify(tree), /Private directory|scope private|hidden child/)
  assert.equal(tree.page?.rows[0]?.descendantCount, 0)
  const continuation = { ...filter, groupKey: tree.page!.groupKey, after: tree.page!.nextCursor, selectionOnly: true }
  const next = await action<ConversationTreeQueryResult>('query', continuation)
  assert.deepEqual(new Set([tree.page?.rows[0]?.rowId, next.page?.selection?.[0]?.rowId]), new Set([first.id, last.id]))
  assert.equal(next.page?.nextCursor, undefined)
  assert.equal((await action<ConversationTreeQueryResult>('query', { ...filter, groupsOnly: true })).counts.all, 2)
  assert.equal((await kernel.queryConversationTrees(filter)).counts.all, 4)
  const page = await request<ConversationListPage>('conversations?sort=id&limit=1')
  assert.deepEqual(page.conversations.map(c => c.id), [last.id])
  const more = await action<ConversationListPage>('list', { sort: 'id', limit: 1, cursor: page.nextCursor })
  assert.deepEqual(more.conversations.map(c => c.id), [first.id])
  assert.equal(more.nextCursor, undefined)
  const explicit = await action<ConversationListPage>('list', { conversationIds: [hidden.id, first.id, child.id] })
  assert.deepEqual(explicit.conversations.map(c => c.id), [first.id])
  assert.deepEqual(asAgent(() => host.listConversations({ limit: 1 })).map(c => c.id), [last.id])
  const visited: number[] = []
  asAgent(() => host.visitConversations({ visit(row) { visited.push(row.id) } }))
  assert.deepEqual(visited, [last.id, first.id])
  asAgent(() => host.visitConversations({ parent() { assert.fail('hidden edge') } }))
  await kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'move', { conversationId: last.id, fromProjectId: allowed, projectId: denied })
  assert.equal((await action<ConversationTreeQueryResult>('query', filter)).counts.all, 1)
  restrict([])
  assert.equal((await action<ConversationTreeQueryResult>('query', filter)).counts.all, 0)
  assert.deepEqual(asAgent(() => host.listConversations()), [])
  await assert.rejects(asAgent(() => kernel.plugins.invokeAction('core:conversations', 'list', { sort: 'id', limit: 1, cursor: page.nextCursor })), { code: 'validation_error' })
})

test('置顶与普通列表共享同一可见目录修订号，游标仍绑定筛选条件和权限', async t => {
  const { kernel, first, last, restrict, projectRef, asAgent } = await setup(t)
  const list = (pinned: boolean, cursor?: string) => asAgent(() => kernel.conversations.listConversationPage({
    level: 'top', pinned, sort: 'id', limit: 1, withRevision: true, cursor,
  }))
  restrict([projectRef])
  const page = list(false)
  assert.ok(page.revision && page.nextCursor)
  assert.equal(list(true).revision, page.revision)
  assert.throws(() => list(true, page.nextCursor), { code: 'validation_error' })
  assert.equal(list(false, page.nextCursor).conversations[0]?.id, first.id)

  restrict([conversationResource(last.id)])
  assert.notEqual(list(false).revision, page.revision)
  assert.throws(() => list(false, page.nextCursor), { code: 'validation_error' })
})

test('子会话点授权不会披露父会话、父链或不可见兄弟的统计', async t => {
  const { kernel, first, host, restrict, request, asAgent } = await setup(t)
  const leaf = await kernel.conversations.createConversation({ parentConversationId: first.id, title: 'selected' })
  restrict([conversationResource(leaf.id)])
  const tree = await request<ConversationTreeQueryResult>('conversations/query', { source: 'all' })
  assert.equal(tree.counts.all, 1)
  assert.equal(tree.page?.rows[0]?.rowId, leaf.id)
  assert.equal(tree.page?.rows[0]?.root.parentConversationId, undefined)
  assert.deepEqual(tree.page?.rows[0]?.ancestorPath, [])
  assert.doesNotMatch(JSON.stringify(tree), /scope first|hidden child/)
  const [summary] = asAgent(() => host.listConversations())
  assert.equal(summary?.id, leaf.id)
  assert.equal(summary?.parentConversationId, undefined)
  asAgent(() => host.visitConversations({ parent() { assert.fail('hidden parent') } }))
})

test('FTS 的 offset、hasMore 和 grep 的扫描预算只使用可见会话，查询中撤权阻断交付', async t => {
  const { kernel, host, faux, first, last, hidden, restrict, projectRef, request, action, asAgent } = await setup(t)
  for (const conv of [first, last, hidden]) {
    faux.setResponses([fauxAssistantMessage('done')])
    await kernel.conversations.submitInput(conv.id, `needleword ${conv.id}`)
    await kernel.conversations.waitForIdle(conv.id)
  }
  restrict([projectRef])
  const ids = [hidden.id, last.id, first.id]
  const hit = await request<ConversationSearchResponse>('search?q=needleword&limit=1')
  assert.equal(hit.hasMore, true)
  const next = await action<ConversationSearchResponse>('search', { q: 'needleword', limit: 1, offset: 1, conversationIds: ids })
  assert.equal(next.hasMore, false)
  assert.deepEqual(new Set([...hit.hits, ...next.hits].map(h => h.conversationId)), new Set([first.id, last.id]))
  assert.deepEqual(await asAgent(() => host.searchConversations('needleword', { conversationId: hidden.id })), { hits: [], hasMore: false })
  assert.deepEqual(await asAgent(() => host.searchConversations('needleword', { offset: 1, limit: 1 })), next)
  const grep = { conversationIds: ids, pattern: 'needleword', limit: 1 }
  const result = await request<ConversationGrepResponse>('conversations/grep', grep)
  assert.deepEqual(result.hits.map(h => h.conversationId), [last.id])
  const visible = await action<ConversationGrepResponse>('grep', { ...grep, conversationIds: ids.slice(1) })
  assert.deepEqual(result, visible)
  const end = await action<ConversationGrepResponse>('grep', { ...grep, cursor: result.nextCursor })
  assert.deepEqual(end.hits.map(h => h.conversationId), [first.id])
  assert.equal(end.hasMore, false)
  assert.deepEqual(await action('grep', { ...grep, conversationIds: [hidden.id] }), { hits: [], scannedEntries: 0, hasMore: false })
  await assert.rejects(asAgent(() => kernel.conversations.grepConversation({
    ...grep, conversationIds: [hidden.id], cursor: result.nextCursor,
  })), { code: 'validation_error' })
  const pending = asAgent(() => host.searchConversations('needleword'))
  restrict([])
  await assert.rejects(pending, { code: 'resource_forbidden' })
  restrict([projectRef])
  const scanning = asAgent(() => kernel.conversations.grepConversation(grep))
  restrict([])
  await assert.rejects(scanning, { code: 'resource_forbidden' })
})

test('直接 Host 查询取插件与调用者权限交集，生命周期检查不能把隐藏占用当作空集合', async t => {
  const { kernel, host, pluginId, first, last, hidden, projectRef, restrict, asAgent } = await setup(t)
  restrict([projectRef], [conversationResource(last.id), conversationResource(hidden.id)])
  assert.deepEqual(host.listConversations().map(c => c.id), [hidden.id, last.id])
  assert.deepEqual(asAgent(() => host.listConversations()).map(c => c.id), [last.id])
  const visit = vi.fn(() => { restrict([], []) })
  assert.throws(() => host.visitConversations({ visit }), { code: 'resource_forbidden' })
  assert.equal(visit.mock.calls.length, 1)
  await assert.rejects(asAgent(() => kernel.plugins.disable(pluginId)), { code: 'plugin_in_use_check_failed' })
  assert.equal(kernel.plugins.get(pluginId)?.enabled, true)
  assert.equal(kernel.conversations.getConversation(first.id).id, first.id)
  assert.equal(kernel.conversations.getConversation(hidden.id).id, hidden.id)
})

test('触发器保留清理在扫描不完整时停止，已经收集的候选不会被删除', async t => {
  const { kernel, host, restrict, asAgent } = await setup(t)
  const tags = [triggerSourceTag('cron', 'retention'), TRIGGER_ISOLATED_TAG]
  const older = await kernel.conversations.createConversation({ tags, ownedBy: 'helmx' })
  const newer = await kernel.conversations.createConversation({ tags, ownedBy: 'helmx' })
  restrict([conversationResource(newer.id)])
  const remove = vi.spyOn(host, 'deleteConversationGuarded')
  await assert.rejects(asAgent(() => pruneIsolatedRuns(host, 'cron', 'retention', 0)), { code: 'resource_forbidden' })
  assert.equal(remove.mock.calls.length, 0)
  for (const { id } of [older, newer]) assert.equal(kernel.conversations.getConversation(id).id, id)
})
