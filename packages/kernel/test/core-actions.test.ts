/**
 * End-to-end tests for kernel `core:*` actions (`core:conversations`, `core:profiles`, `core:models`,
 * `core:providers`, `core:omnibox`, `core:nodes`, `core:plugins`, `core:asks`, `core:skills`, `core:templates`, `core:preferences`):
 * parity, discovery, self-mutation/self-approval guards (`409`), honest `origin: 'agent'`,
 * `expectedStateSeq` CAS + TOCTOU races, secret masking, managed protections, FTS & grep bounds.
 */
import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { describe, it, vi } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  ARCHIVED_TAG,
  assertSchemaCompilable,
  CONTENT_PROTECTION_CAPABILITY_ID,
  conversationResource,
  CORE_CLI_COMMAND_PATHS,
  HelmxError,
  MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH,
  validateOrThrow,
  type ActionManifest,
  type AskResult,
  type ContentProtection,
  type ConversationListPage,
  type ConversationListQuery,
  type ConversationSummary,
  type ConversationTreeQuery,
  type ConversationTreeQueryResult,
  type ConversationTreeRow,
  type HelmxHostApi,
  type HumanChannelHandle,
  type JsonSchema,
} from '@helmx/protocol'
import { createPluginManagement } from '@helmx/plugin-build'
import { createHubHandler, handleApi } from '@helmx/hub-http'
import { actionCliCommand } from '../src/runtime/action-prompts.js'
import { indexConversationTreeQuery, prepareConversationTreeQuery, readConversationTreeQuery } from '../src/runtime/conversation-tree-query.js'
import { conversationTreeFixture } from '../src/testing/conversation-tree-source.js'
import { getModelDefaults, updateModelDefaults } from '../src/runtime/model-config-helpers.js'
import { systemSectionsOf } from '../src/runtime/hook-projection.js'
import type { KernelRuntime } from '../src/runtime/index.js'
import { createBarrier, deferred, makeConversationSummary, waitFor, type CleanupRegistrar } from './helpers.js'
import { assertThinking, harnessOf, pauseInput, pauseLookup, trackerOf } from './helpers/conv-fixture.js'
import { apiCall, expectApi } from './helpers/http-api.js'
import { submitAndWait, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

// 会话 cwd 必须是目标平台的原生绝对路径（win32 节点拒绝不可映射的 POSIX 根），且不能沿用进程默认 cwd：
// Windows CI 的 C:\Users\runneradmin\… 会命中 'ra' 之类的子串搜索，让标题搜索用例随环境漂移。
const fixtureDir = resolve('/fixture')

const useCoreRuntime = (t: CleanupRegistrar) =>
  openTestRuntime(t, { pluginManagementProvider: createPluginManagement, prefix: 'helmx-core-actions-' })

const actionPath = (domain: string, action: string) =>
  `/api/actions/${encodeURIComponent(`core:${domain}`)}/${encodeURIComponent(action)}`

const postOk = (k: KernelRuntime, domain: string, action: string, input: unknown, conversationId?: number) =>
  expectApi(k, 'POST', actionPath(domain, action), { input, conversationId })

const postErr = (
  k: KernelRuntime, domain: string, action: string, input: unknown, status: number, code?: string, conversationId?: number,
) => expectApi(k, 'POST', actionPath(domain, action), { input, conversationId }, status, code)

const apiErr = (k: KernelRuntime, method: string, path: string, status: number, code: string, body?: unknown) =>
  expectApi(k, method, path, body, status, code)

async function runActionTool(k: KernelRuntime, args: Record<string, unknown>, conversationId: number) {
  const tool = k.registry.snapshot().tools().find((e) => e.tool.name === 'run_action')?.tool as unknown as {
    execute(a: Record<string, unknown>, api: { conversationId: number }, ctx: object): Promise<{
      output: Array<{ type: 'text'; text: string }>; isError?: boolean
    }>
  }
  assert.ok(tool, 'run_action tool must be registered')
  const res = await tool.execute(args, { conversationId }, {})
  return { text: res.output[0]?.text ?? '', isError: res.isError }
}

async function assertSearchResolvesEntry(
  k: KernelRuntime, cid: number, q: string, expectedKind: string, check: (entry: Record<string, unknown>) => void,
): Promise<number> {
  const { hits } = (await postOk(k, 'conversations', 'search', { q })) as { hits: Array<{ conversationId: number; entryId?: number }> }
  const hit = hits.find((h) => h.conversationId === cid)
  assert.ok(hit && typeof hit.entryId === 'number' && Number.isSafeInteger(hit.entryId) && hit.entryId > 0)
  const entry = (await postOk(k, 'conversations', 'entry', { conversationId: cid, entryId: hit.entryId })) as Record<string, unknown>
  assert.equal(entry.id, hit.entryId)
  assert.equal(entry.kind, expectedKind)
  check(entry)
  return hit.entryId
}

describe('Core actions (core:*) parity, discovery, and security invariants', () => {
  it('binds the same process subject to dedicated HTTP and core Action point reads', async t => {
    const k = await useCoreRuntime(t)
    const caller = await k.conversations.createConversation()
    const { id } = await k.conversations.createConversation()
    const token = k.processTokenForScope({ nodeId: 'local', conversationId: caller.id })
    const handle = createHubHandler(k)
    const dir = join(k.dataDir, 'resource-access')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      { id: `agent:${caller.id}`, groups: [], grants: [] },
    ] }))
    for (const [action, suffix, extra] of [
      ['get', '?view=summary', { view: 'summary' }], ['entry', '/entries/1', { entryId: 1 }],
      ['queued_input', '/queued-input/1', { submissionId: 1 }], ['artifacts_list', '/artifacts', {}],
    ] as const) {
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
      for (const request of [
        new Request(`http://hub/api/conversations/${id}${suffix}`, { headers }),
        new Request(`http://hub${actionPath('conversations', action)}`, {
          method: 'POST', headers, body: JSON.stringify({ conversationId: id, input: { conversationId: id, ...extra } }),
        }),
      ]) {
        const response = await handle(request)
        assert.equal(response.status, 403, request.url)
        assert.equal((await response.json() as { error: { code: string } }).error.code, 'resource_forbidden')
      }
    }
  })

  it('filters pinned and unpinned conversation list pages on HTTP', async (t) => {
    const k = await useCoreRuntime(t)
    const tag = 'pin-filter'
    const pinned = await k.conversations.createConversation({ tags: [tag] })
    const unpinned = await k.conversations.createConversation({ tags: [tag] })
    await k.conversations.updateConversation(pinned.id, { pinned: true })
    for (const [filter, id] of [[true, pinned.id], [false, unpinned.id]] as const) {
      const page = await expectApi(k, 'GET', `/api/conversations?tag=${tag}&pinned=${filter}`) as ConversationListPage
      assert.deepEqual(page.conversations.map(c => c.id), [id])
    }
  })

  it('opts into archive and child title search by Pinyin, initials and compact subsequence on list pages', async (t) => {
    const k = await useCoreRuntime(t)
    const tag = 'fuzzy-list'
    const archived = await k.conversations.createConversation({ title: '重构归档报告', cwd: fixtureDir, tags: [tag, ARCHIVED_TAG, 'release audit'] })
    const child = await k.conversations.createConversation({ title: '重构工作记录', parentConversationId: archived.id, tags: [tag] })
    const english = await k.conversations.createConversation({ title: 'API Design Review', cwd: fixtureDir, tags: [tag] })
    const params = (q: string) => `/api/conversations?tag=${tag}&q=${encodeURIComponent(q)}`
    const list = async (input: ConversationListQuery): Promise<ConversationListPage> => postOk(k, 'conversations', 'list', { tag, ...input })
    const ids = (page: ConversationListPage) => page.conversations.map(c => c.id)

    assert.deepEqual(ids(await expectApi(k, 'GET', params('chonggou')) as ConversationListPage), [])
    assert.deepEqual(ids(await list({ q: 'cggd', fuzzy: false })), [])
    assert.deepEqual(ids(await list({ q: '"release audit"' })), [archived.id])
    assert.deepEqual(ids(await list({ q: 'chonggou ra', fuzzy: true })), [archived.id])
    for (const [q, id] of [['cggd', archived.id], ['adr', english.id], ['dsgn', english.id]] as const) {
      assert.deepEqual(ids(await expectApi(k, 'GET', `${params(q)}&fuzzy=true`) as ConversationListPage), [id])
    }
    assert.deepEqual(ids(await list({ q: 'dsgn review', fuzzy: true })), [])
    assert.deepEqual(ids(await list({ q: 'chonggou', fuzzy: true, level: 'top' })), [archived.id])
    assert.deepEqual(ids(await list({ q: 'chonggou', fuzzy: true, conversationIds: [child.id] })), [child.id])

    const filter = { q: 'chonggou', fuzzy: true, sort: 'id', limit: 1, withRevision: true } as const
    const first = await list(filter)
    assert.deepEqual(ids(first), [child.id])
    assert.ok(first.nextCursor)
    const second = await list({ ...filter, cursor: first.nextCursor })
    assert.deepEqual(ids(second), [archived.id])
    assert.equal(second.revision, first.revision)
    assert.equal(second.nextCursor, undefined)
    await postErr(k, 'conversations', 'list', { ...filter, tag, cursor: first.nextCursor, fuzzy: false }, 400, 'validation_error')
    await apiErr(k, 'GET', '/api/conversations?fuzzy=true', 400, 'validation_error')
    const long = 'a'.repeat(MAX_CONVERSATION_LIST_FUZZY_QUERY_LENGTH + 1)
    assert.deepEqual(ids(await list({ q: long })), [])
    await postErr(k, 'conversations', 'list', { q: long, fuzzy: true }, 400, 'validation_error')
  })

  it('returns the hub event watermark for opt-in ID reads on HTTP and the shared action', async (t) => {
    const k = await useCoreRuntime(t)
    const conv = await k.conversations.createConversation({ title: 'Before' })
    const updated = await k.conversations.updateConversation(conv.id, { title: 'After' })
    const bootId = k.events.bootId
    const updateSeq = k.events.seq
    const ids = [conv.id, Number.MAX_SAFE_INTEGER]
    const url = `/api/conversations?conversationIds=${encodeURIComponent(JSON.stringify(ids))}`
    const legacy = await expectApi(k, 'GET', url)
    assert.deepEqual(Object.keys(legacy), ['conversations'])
    assert.deepEqual(legacy.conversations.map((c: ConversationSummary) => [c.id, c.title, c.stateChangeSeq]), [[conv.id, 'After', updated.stateChangeSeq]])
    assert.deepEqual(await expectApi(k, 'GET', `${url}&withWatermark=true`), { ...legacy, watermark: { bootId, seq: updateSeq } })
    assert.deepEqual(await postOk(k, 'conversations', 'list', { conversationIds: ids, withWatermark: true }), { ...legacy, watermark: { bootId, seq: updateSeq } })

    await k.conversations.deleteConversation(conv.id)
    const deleteSeq = k.events.seq
    assert.ok(deleteSeq > updateSeq)
    assert.deepEqual(await expectApi(k, 'GET', `${url}&withWatermark=true`), { conversations: [], watermark: { bootId, seq: deleteSeq } })
    await apiErr(k, 'GET', '/api/conversations?withWatermark=true', 400, 'validation_error')
    await postErr(k, 'conversations', 'list', { withWatermark: true }, 400, 'validation_error')
    await apiErr(k, 'GET', `${url}&withWatermark=maybe`, 400, 'validation_error')
    assert.deepEqual(await expectApi(k, 'GET', `${url}&withWatermark=false`), { conversations: [] })
  })

  it('seeks past the list cursor and stops after the next matching conversation', async (t) => {
    const k = await useCoreRuntime(t)
    const tag = 'paging-regression'
    for (let i = 0; i < 24; i++) await k.conversations.createConversation({ tags: [tag] })
    const ordered = k.conversations.listConversations({ sort: 'updatedAt', tag }).map((c) => c.id)
    const list = async (input: ConversationListQuery): Promise<ConversationListPage> => postOk(k, 'conversations', 'list', input)
    const filter = { tag, status: 'idle' } as const
    const first = await list({ ...filter, limit: 16 })
    assert.deepEqual(first.conversations.map((c) => c.id), ordered.slice(0, 16))
    assert.ok(first.nextCursor)

    const fullList = vi.spyOn(k['store'], 'listConvs')
    const summaries = vi.spyOn(trackerOf(k), 'summaryOf')
    try {
      const second = await list({ ...filter, cursor: first.nextCursor, limit: 2 })
      assert.deepEqual(second.conversations.map((c) => c.id), ordered.slice(16, 18))
      assert.ok(second.nextCursor)
      assert.deepEqual(new Set(summaries.mock.calls.map(([id]) => id)), new Set(ordered.slice(16, 19)))

      summaries.mockClear()
      const ids = [ordered[22]!, ordered[0]!, ordered[22]!, Number.MAX_SAFE_INTEGER]
      const scoped = await list({ ...filter, conversationIds: ids })
      assert.deepEqual(scoped.conversations.map((c) => c.id), [ordered[0], ordered[22]])
      assert.equal(scoped.nextCursor, undefined)
      assert.deepEqual(new Set(summaries.mock.calls.map(([id]) => id)), new Set(ids.slice(0, 2)))
      assert.equal(fullList.mock.calls.length, 0)
    } finally {
      summaries.mockRestore()
      fullList.mockRestore()
    }
  })

  it('queries one group in both directions and anchors to exact root or child rows', async (t) => {
    const k = await useCoreRuntime(t)
    const create = (title: string, parentConversationId?: number) => k.conversations.createConversation({ title, parentConversationId, cwd: parentConversationId === undefined ? fixtureDir : undefined })
    const snapshot = k.events.currentSnapshot()
    const root = await create('query-fixture root')
    const child = await create('query-fixture child', root.id)
    const leaf = await create('query-fixture leaf', child.id)
    const unrelated = await create(`query-fixture mentions #${leaf.id}`)
    await k.conversations.updateConversation(root.id, { pinned: true })
    const currentRoot = k.conversations.getConversation(root.id)
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => postOk(k, 'conversations', 'query', input)
    const filters = { q: 'query-fixture', groupBy: 'node', limit: 2 }
    const first = await query(filters)
    const ids = (r: ConversationTreeQueryResult) => r.page?.rows.map(row => row.rowId)
    assert.deepEqual(first.groups.map(({ key, kind, count }) => ({ key, kind, count })), [{ key: 'node:local', kind: 'node', count: 4 }])
    assert.deepEqual(first.counts, { all: 4, needs_attention: 0, running: 0, unread_done: 0, idle: 4, archived: 0 })
    assert.deepEqual(ids(first), [root.id, leaf.id])
    assert.ok(first.page?.nextCursor)
    assert.equal(first.page.rows[0]?.root.stateChangeSeq, currentRoot.stateChangeSeq)
    assert.equal(first.bootId, k.events.bootId)
    assert.equal(first.seq, k.events.seq)
    const groupKey = first.page.groupKey
    const second = await query({ ...filters, groupKey, after: first.page.nextCursor })
    assert.deepEqual(ids(second), [child.id, unrelated.id])
    assert.equal(second.page?.startIndex, 2)
    assert.ok(second.page?.previousCursor)
    assert.deepEqual(ids(await query({ ...filters, groupKey, before: second.page.previousCursor })), ids(first))
    const select = { ...filters, groupKey, selectionOnly: true, rowsRevision: first.rowsRevision } as const
    const summaries = vi.spyOn(trackerOf(k), 'summaryOf')
    t.onTestFinished(() => summaries.mockRestore())
    const forward = await query({ ...select, after: first.page.nextCursor })
    const backward = await query({ ...select, before: forward.page!.previousCursor })
    assert.equal(summaries.mock.calls.length, 0)
    for (const [cards, batch] of [[first, backward], [second, forward]] as const) {
      assert.deepEqual(batch.groups, cards.groups)
      assert.equal(batch.rowsRevision, cards.rowsRevision)
      assert.deepEqual(batch.page, { ...cards.page, rows: [], selection: cards.page!.rows.map(({ rowId, root, bucket, subtreeRevision, descendantCount }) => {
        const { id, ownedBy, status, pinned, unread, tags, stateChangeSeq } = root
        return { rowId, bucket, descendantCount, ...(subtreeRevision && { subtreeRevision }),
          ...(rowId === id && { root: { id, ownedBy, status, pinned, unread, tags, stateChangeSeq } }) }
      }) })
    }
    assert.deepEqual(ids(await query({ ...filters, groupKey, after: backward.page!.nextCursor })), ids(second))
    const anchored = await query({ ...filters, anchorRowId: child.id })
    assert.deepEqual(ids(anchored), [leaf.id, child.id])
    const exact = await query({ q: `#${leaf.id}` })
    assert.deepEqual(ids(exact), [leaf.id])
    const [row] = exact.page!.rows
    assert.equal(row?.root.id, root.id)
    assert.equal(row?.childMatch?.id, leaf.id)
    assert.deepEqual(row?.ancestorPath.map(a => a.id), [root.id, child.id])
    assert.equal(row?.targetStateChangeSeq, leaf.stateChangeSeq)
    const numeric = { q: String(leaf.id), project: fixtureDir }
    const matches = await query(numeric)
    assert.deepEqual(matches.groups.map(group => [group.key, group.count]), [['pinned', 1], ['bucket:idle', 1]])
    assert.deepEqual(ids(matches), [leaf.id])
    assert.deepEqual(ids(await query({ ...numeric, groupKey: 'bucket:idle' })), [unrelated.id])
    const childSelection = await query({ ...numeric, groupKey: 'pinned', selectionOnly: true })
    assert.deepEqual(childSelection.page?.selection?.map(row => [row.rowId, row.root]), [[leaf.id, undefined]])
    assert.equal(snapshot.conversations.some(c => c.id === root.id), false)
    assert.deepEqual(ids(await query({ q: `#${root.id}`, rootsOnly: true, source: 'human' })), [root.id])
    assert.deepEqual(ids(await query({ q: String(leaf.id), project: fixtureDir, rootsOnly: true })), [unrelated.id])
    for (const invalid of [
      { ...filters, groupKey: 'node:other', after: first.page.nextCursor },
      { ...filters, q: 'different', groupKey, after: first.page.nextCursor },
      { ...filters, groupKey, before: 'invalid' },
      { ...filters, after: first.page.nextCursor },
      { ...filters, groupKey, after: first.page.nextCursor, anchorRowId: leaf.id },
      { ...filters, selectionOnly: true }, { ...filters, groupKey, selectionOnly: false },
      { ...select, anchorRowId: root.id }, { ...select, groupsOnly: true }, { ...select, groupsOnly: false },
      { groupKey, selectionOnly: true, recentIdle: true },
      { ...filters, limit: 101 },
      { ...filters, timeZone: 'invalid' },
    ]) {
      await postErr(k, 'conversations', 'query', invalid, 400, 'validation_error')
      await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', invalid)
    }
    await k.conversations.deleteConversation(leaf.id)
    await postErr(k, 'conversations', 'query', { ...filters, groupKey, after: first.page.nextCursor }, 409, 'conversation_query_rows_changed')
    await postErr(k, 'conversations', 'query', { ...filters, anchorRowId: leaf.id }, 404, 'not_found')
    await k.conversations.deleteConversation(root.id)
    assert.equal((await query({ q: `#${child.id}` })).page, null)
    await apiErr(k, 'POST', '/api/conversations/query', 409, 'conversation_query_rows_changed',
      { ...filters, groupKey, selectionOnly: true, before: second.page.previousCursor })
    assert.deepEqual(ids(await query({ ...filters, groupKey })), [unrelated.id])
  })

  it('reads a bounded recent idle root page within a public directory before projecting summaries', async (t) => {
    const k = await useCoreRuntime(t)
    const olderCreation = await k.conversations.createConversation({ title: 'Recently updated' })
    const newerTie = await k.conversations.createConversation({ title: 'Newer creation' })
    const olderTie = await k.conversations.createConversation({ title: 'Older creation' })
    const latest = await k.conversations.createConversation({ title: 'Latest' })
    const pinned = await k.conversations.createConversation({ title: 'Pinned' })
    await k.conversations.updateConversation(pinned.id, { pinned: true })
    const archived = await k.conversations.createConversation({ title: 'Archived', tags: [ARCHIVED_TAG] })
    const automated = await k.conversations.createConversation({ title: 'Automated', ownedBy: 'helmx' })
    const child = await k.conversations.createConversation({ parentConversationId: olderCreation.id })
    const independent = await k.conversations.createConversation({ title: 'Outside' })
    const roots = [olderCreation, newerTie, olderTie, latest, pinned, archived, automated, child]
    const baseTime = Date.now()
    for (const [index, conv] of [...roots, independent].entries()) {
      const meta = k['store'].getConv(conv.id)!
      k['store'].upsertConv({ ...meta, createdAt: baseTime + [1, 3, 2, 4, 5, 6, 7, 8, 9][index]!,
        updatedAt: baseTime + (conv === child ? 0 : index + 1) })
      k['store'].setConversationTouch(conv.id, baseTime + [200, 100, 100, 300, 300, 300, 300, 50, 400][index]!, 0)
    }
    const pluginId = 'ext:quiet-recent'
    await k.plugins.register(makeTestPlugin(pluginId, ctx => {
      ctx.doc('directory', { revision: 1, groups: [{ id: 'project', label: 'Project' }],
        byConversation: Object.fromEntries(roots.map(root => [root.id, 'project'])) }, { public: true })
      ctx.ui.sidebarItem({ id: 'directory', label: 'Directory', target: `screen:${pluginId}/directory`,
        conversationGroups: { doc: 'directory', groupParam: 'group', label: 'Group' } })
    }))
    const read = vi.spyOn(k.conversations, 'getConversation')
    t.onTestFinished(() => { read.mockRestore() })
    const request = { recentIdle: true, scope: `groups:${pluginId}/directory/project`, limit: 2 } as const
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', input)
    const first = await query(request)
    assert.deepEqual(first.page?.rows.map(row => row.root.id), [latest.id, olderCreation.id])
    assert.deepEqual(read.mock.calls, [[latest.id], [olderCreation.id]])
    assert.equal(first.page?.nextCursor, undefined)
    assert.deepEqual(await postOk(k, 'conversations', 'query', request), first)
    const allQuiet = await query({ ...request, limit: 8 })
    assert.deepEqual(allQuiet.page?.rows.map(row => row.root.id), [latest.id, olderCreation.id, newerTie.id, olderTie.id])
    const idle = await query({ bucket: 'idle', scope: request.scope })
    assert.equal(idle.counts.idle, 5)
    assert.deepEqual(idle.page?.rows.map(row => row.root.id), [pinned.id, latest.id, olderCreation.id, newerTie.id, olderTie.id])
    const input = { bucket: 'idle', scope: request.scope, groupKey: 'flat', limit: 2 } as const
    const page = await query(input)
    const next = { ...input, after: page.page!.nextCursor! }
    assert.deepEqual((await query(next)).page?.rows.map(row => row.rowId), [olderCreation.id, newerTie.id])
    k['store'].setConversationTouch(olderTie.id, baseTime + 500, 1)
    await apiErr(k, 'POST', '/api/conversations/query', 409, 'conversation_query_rows_changed', next)
    assert.deepEqual((await query(input)).page?.rows.map(row => row.rowId), [pinned.id, olderTie.id])
    k['store'].setConversationTouch(olderTie.id, baseTime + 100, 2)
    assert.deepEqual((await query({ ...next, selectionOnly: true })).page?.selection?.map(row => row.rowId), [olderCreation.id, newerTie.id])
    assert.equal((await query({ ...request, scope: `groups:${pluginId}/directory/` })).page?.rows[0]?.root.id, independent.id)
    await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', { ...request, q: 'latest' })
  })

  it('reuses archive group indexes across pages and refreshes only when relevant data changes', async (t) => {
    const k = await useCoreRuntime(t)
    const first = await k.conversations.createConversation({ title: 'alpha scope', tags: [ARCHIVED_TAG, 'retain'] })
    const second = await k.conversations.createConversation({ title: 'alpha scope', tags: [ARCHIVED_TAG, 'retain'] })
    const list = vi.spyOn(k.conversations, 'conversationTreeSource')
    const read = vi.spyOn(k.conversations, 'getConversation')
    t.onTestFinished(() => { list.mockRestore(); read.mockRestore() })
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', input)
    const filters = { bucket: 'archived', q: 'alpha', groupBy: 'profile', limit: 1 } as const

    const groups = await query({ ...filters, groupsOnly: true })
    assert.equal(groups.page, null)
    assert.equal(groups.counts.archived, 2)
    assert.equal(read.mock.calls.length, 0)
    assert.equal(list.mock.calls.length, 1)
    const groupKey = groups.groups[0]!.key
    await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', { ...filters, groupsOnly: true, groupKey })

    const selected = await query({ ...filters, groupKey, selectionOnly: true, rowsRevision: groups.rowsRevision })
    assert.equal(selected.page?.selection?.[0]?.root?.id, second.id)
    assert.equal(read.mock.calls.length, 0)
    const page = (await query({ ...filters, groupKey })).page!
    assert.equal(page.rows[0]?.rowId, second.id)
    assert.deepEqual(page.rows[0]?.root.tags, [ARCHIVED_TAG, 'retain'])
    assert.equal(page.rows[0]?.root.model, second.model)
    assert.equal(page.rows[0]?.root.thinkingLevel, second.thinkingLevel)
    assert.deepEqual(read.mock.calls, [[second.id]])
    k.events.publish('notification', { level: 'info', title: 'Independent event' })
    k.events.publish('plugin.doc.updated', { doc: { pluginId: 'ext:unrelated', name: 'stats', value: {} } })
    k['store'].setLastEntryId(first.id, 124)
    trackerOf(k).mirrors.get(first.id)!.lastEntryId = 124
    const next = await query({ ...filters, groupKey, after: page.nextCursor })
    assert.deepEqual(read.mock.calls, [[second.id], [first.id]])
    assert.equal(next.page?.rows[0]?.root.lastEntryId, 124)
    assert.equal(next.seq, k.events.seq)
    assert.equal(list.mock.calls.length, 1)

    const removeRedaction = k.stash.addRedaction('alpha')
    assert.equal((await query({ ...filters, groupsOnly: true })).counts.archived, 0)
    removeRedaction()
    await k.conversations.updateConversation(second.id, { tags: ['retain'] })
    assert.equal((await query({ ...filters, groupsOnly: true })).counts.archived, 1)
    await k.conversations.deleteConversation(first.id)
    assert.equal((await query({ ...filters, groupsOnly: true })).counts.archived, 0)
  })

  it('keeps tree indexes through live frames and context measurements, including initial usage', async t => {
    const k = await useCoreRuntime(t)
    const root = await k.conversations.createConversation({ title: 'Cached root' })
    const source = vi.spyOn(k.conversations, 'conversationTreeSource')
    t.onTestFinished(() => source.mockRestore())
    const query = () => k.queryConversationTrees({ groupsOnly: true })
    const before = await query()
    for (let i = 0; i < 1000; i++) {
      k.events.publishTransientLive({ conversationId: root.id, text: String(i), tools: [], updatedAt: i })
    }
    await trackerOf(k).ensureContextUsage(root.id)
    const summary = k.conversations.getConversation(root.id)
    assert.ok(summary.contextUsage)
    assert.equal(summary.touchedAt, root.createdAt)
    const after = await query()
    assert.ok(after.seq > before.seq)
    assert.equal(after.rowsRevision, before.rowsRevision)
    assert.equal(source.mock.calls.length, 1)
    await k.conversations.updateConversation(root.id, { pinned: true })
    assert.notEqual((await query()).rowsRevision, before.rowsRevision)
    assert.equal(source.mock.calls.length, 2)
  })

  it('uses point reads for exact sidebar roots without poisoning overview filter options', async t => {
    const k = await useCoreRuntime(t)
    const root = await k.conversations.createConversation({ title: 'Root' })
    const child = await k.conversations.createConversation({ parentConversationId: root.id })
    const filters = { q: `#${root.id}`, rootsOnly: true }
    const scan = vi.spyOn(k['store'], 'scanConvsByRecency')
    t.onTestFinished(() => scan.mockRestore())
    const sidebar = await k.queryConversationTrees({ ...filters, includeOptions: false })
    assert.equal(sidebar.page?.rows[0]?.descendantCount, 1)
    assert.equal(sidebar.options, undefined)
    assert.equal((await k.queryConversationTrees({ ...filters, q: `#${child.id}`, includeOptions: false })).page, null)
    assert.equal(scan.mock.calls.length, 0)
    const overview = await k.queryConversationTrees(filters)
    assert.equal(scan.mock.calls.length, 1)
    assert.equal(overview.rowsRevision, sidebar.rowsRevision)
    assert.ok(overview.options?.profiles.some(profile => profile.id === root.profileId))
    assert.deepEqual(overview.page, sidebar.page)
  })

  it('indexes more than 100k cold roots once and projects only rows on the requested pages', async t => {
    const k = await useCoreRuntime(t)
    const count = 100_101
    const sample = makeConversationSummary({ status: 'idle', unread: false, createdAt: 1_900_000_000_000 })
    const read = vi.fn((id: number) => ({ ...sample, id }))
    const source = vi.spyOn(k.conversations, 'conversationTreeSource').mockImplementation(() => ({
      ordered: (function* () { for (let id = count; id > 0; id--) yield { ...sample, id } })(),
      parents: [], meta: read, read, hasActivity: () => false,
    }))
    const pageRead = vi.spyOn(k.conversations, 'getConversation').mockImplementation(read)
    t.onTestFinished(() => { source.mockRestore(); pageRead.mockRestore() })
    const groups = await k.queryConversationTrees({ groupsOnly: true })
    assert.equal(groups.counts.all, count)
    assert.equal(read.mock.calls.length, 0)
    const query = { groupKey: groups.groups[0]!.key, rowsRevision: groups.rowsRevision, limit: 5 }
    const first = await k.queryConversationTrees(query)
    const second = await k.queryConversationTrees({ ...query, after: first.page!.nextCursor })
    const tail = await k.queryConversationTrees({ ...query, anchorRowId: 1 })
    assert.deepEqual(second.page?.rows.map(row => row.rowId), [100096, 100095, 100094, 100093, 100092])
    assert.deepEqual(tail.page?.rows.map(row => row.rowId), [5, 4, 3, 2, 1])
    assert.equal(source.mock.calls.length, 1)
    assert.equal(read.mock.calls.length, 15)
  })

  it('shares the projection of a large tree across matching child pages', async t => {
    const k = await useCoreRuntime(t)
    const count = 83_000
    const sample = makeConversationSummary({ status: 'idle', unread: false, title: 'shared hit', createdAt: 1 })
    const meta = (id: number) => ({ ...sample, id, parentConversationId: id === 1 ? undefined : 1 })
    const read = vi.fn(meta)
    const source = vi.spyOn(k.conversations, 'conversationTreeSource').mockImplementation(() => ({
      ordered: (function* () { for (let id = count; id > 0; id--) yield meta(id) })(),
      parents: (function* () { for (let id = count; id > 1; id--) yield { id, parentConversationId: 1 } })(),
      meta, read, hasActivity: () => false,
    }))
    const pageRead = vi.spyOn(k.conversations, 'getConversation').mockImplementation(read)
    t.onTestFinished(() => { source.mockRestore(); pageRead.mockRestore() })
    const first = await k.queryConversationTrees({ q: 'shared hit' })
    assert.equal(first.counts.all, count)
    assert.equal(first.page!.rows[0]!.descendantCount, count - 1)
    assert.ok(first.page!.rows[0]!.subtreeRevision)
    const continuation = { q: 'shared hit', groupKey: first.page!.groupKey, after: first.page!.nextCursor }
    read.mockClear()
    const selection = await k.queryConversationTrees({ ...continuation, selectionOnly: true })
    assert.equal(read.mock.calls.length, 0)
    assert.equal(selection.page?.selection?.length, 50)
    assert.ok(selection.page!.selection!.every(hit => !('root' in hit) && hit.descendantCount === count - 1))
    const next = await k.queryConversationTrees(continuation)
    assert.equal(next.page!.startIndex, 50)
    assert.equal(next.page!.rows[0]!.rowId, count - 49)
    assert.equal(next.page!.rows[0]!.subtreeRevision, undefined)
    assert.equal(source.mock.calls.length, 1)
    assert.ok(read.mock.calls.length < 300)
  })

  it('refreshes the group for a changed representative or ancestor without moving the row cursor', () => {
    const rows = [1, 2, 3].map(id => makeConversationSummary({
      id, parentConversationId: id === 1 ? undefined : id - 1, title: `row-${id}`, updatedAt: id, status: 'idle', unread: false,
    }))
    const context = { bootId: 'test', seq: 1, redact: (text: string) => text, read: (id: number) => rows[id - 1] }
    const query = (q?: string) => {
      const prepared = prepareConversationTreeQuery({ q }, context.bootId, 1)
      const index = indexConversationTreeQuery(prepared, {
        conversations: conversationTreeFixture(rows), profiles: [], activePlugins: new Set(), redact: context.redact,
        directories: { directories: new Map(), unavailableDirectories: new Set() },
      })
      return readConversationTreeQuery({ q }, prepared, index, context)
    }
    for (const [id, q] of [[2, '#3'], [3, undefined]] as const) {
      const before = query(q)
      const changed = rows[id - 1]!
      rows[id - 1] = { ...changed, title: 'renamed', stateChangeSeq: changed.stateChangeSeq + 1 }
      const after = query(q)
      const row = after.page!.rows[0]!
      assert.equal(q ? row.ancestorPath.at(-1)?.title : row.representative.title, 'renamed')
      assert.equal(before.rowsRevision, after.rowsRevision)
      assert.notEqual(before.groups[0]!.projectionRevision, after.groups[0]!.projectionRevision)
    }
  })

  it('keeps metadata pages bounded and binds continuation to their ordered content', async (t) => {
    const k = await useCoreRuntime(t)
    const conversations = Array.from({ length: 4200 }, (_, i) => makeConversationSummary({
      id: i + 1, cwd: `/fixture/${'x'.repeat(1000)}/project-${i}`, tags: [ARCHIVED_TAG],
    }))
    const list = vi.spyOn(k.conversations, 'conversationTreeSource').mockImplementation(() => conversationTreeFixture(conversations))
    const read = vi.spyOn(k.conversations, 'getConversation').mockImplementation(id => conversations[id - 1]!)
    t.onTestFinished(() => { list.mockRestore(); read.mockRestore() })
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', input)
    const filters = { bucket: 'archived', groupBy: 'project', groupsOnly: true, includeOptions: false } as const
    const first = await query(filters)
    assert.ok(first.metadataRevision)
    assert.ok(first.nextMetadataOffset)
    assert.equal(first.page, null)
    assert.equal(first.options, undefined)
    assert.equal(first.counts.archived, conversations.length)
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < 262_400)
    const continuation = { ...filters, metadataOffset: first.nextMetadataOffset, metadataRevision: first.metadataRevision }
    const groupKey = first.groups[0]!.key
    const rows = await query({ bucket: 'archived', groupBy: 'project', groupKey, limit: 1 })
    assert.deepEqual(rows.groups, [first.groups[0]])
    assert.equal(rows.options, undefined)
    assert.equal(rows.nextMetadataOffset, undefined)
    assert.equal(rows.page?.rows.length, 1)
    assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 12_000)
    k.events.publish('notification', { level: 'info', title: 'Independent event' })
    const second = await query(continuation)
    assert.ok(second.seq > first.seq)
    assert.equal(second.metadataRevision, first.metadataRevision)
    assert.equal(second.rowsRevision, first.rowsRevision)
    assert.ok(!first.groups.some(group => second.groups.some(other => other.key === group.key)))
    assert.equal(list.mock.calls.length, 1)
    await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', { ...filters, metadataOffset: 1 })
    await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', { ...filters, metadataRevision: first.metadataRevision })
    const replacement = { ...conversations[0]!, cwd: '/fixture/replacement' }
    conversations[0] = replacement
    k['store'].upsertConv({ ...k['store'].getConv(replacement.id)!, cwd: replacement.cwd })
    k.events.publish('conversation.upsert', replacement)
    await apiErr(k, 'POST', '/api/conversations/query', 409, 'conversation_query_metadata_changed', continuation)
    const next = await query(filters)
    assert.equal(next.counts.archived, first.counts.archived)
    assert.notEqual(next.metadataRevision, first.metadataRevision)
  })

  it('binds cursors and explicit revisions to global membership and order while allowing card-only changes', () => {
    const rows = ['/a', '/b', '/a', '/b'].map((cwd, i) => makeConversationSummary({ id: i + 1, cwd, createdAt: i + 1 }))
    const query = (page: ConversationTreeQuery, bootId = 'boot') => {
      const input = { groupBy: 'project', groupKey: 'project:/a', limit: 1, ...page }
      const prepared = prepareConversationTreeQuery(input, bootId, 1)
      const redact = (value: string) => value
      const index = indexConversationTreeQuery(prepared, {
        conversations: conversationTreeFixture(rows), profiles: [], activePlugins: new Set(), redact,
        directories: { directories: new Map(), unavailableDirectories: new Set() },
      })
      return readConversationTreeQuery(input, prepared, index, { bootId, seq: 1, read: id => rows[id - 1], redact })
    }
    const first = query({})
    const after = first.page!.nextCursor!
    const before = query({ after, selectionOnly: true }).page!.previousCursor!
    rows[0] = { ...rows[0]!, title: 'renamed', stateChangeSeq: 20 }
    const updated = query({ after })
    assert.equal(updated.page!.rows[0]!.root.title, 'renamed')
    assert.equal(updated.rowsRevision, first.rowsRevision)
    assert.notEqual(updated.groups[0]!.projectionRevision, first.groups[0]!.projectionRevision)
    const stale = isHelmxError('conversation_query_rows_changed', 409)
    assert.throws(() => query({ after }, 'restarted'), stale)
    rows[1] = { ...rows[1]!, pinned: true }
    assert.deepEqual(query({}).groups, updated.groups)
    assert.throws(() => query({ after }), stale)
    assert.throws(() => query({ before, selectionOnly: true }), stale)
    assert.throws(() => query({ rowsRevision: first.rowsRevision, selectionOnly: true }), stale)

    for (const row of rows) row.tags = [ARCHIVED_TAG]
    const catalog = { groupKey: undefined, groupsOnly: true, includeOptions: false, bucket: 'archived' } as const
    const archived = query(catalog)
    // Pinned edits made during an approval and runtime overrides can preserve the CAS sequence.
    rows[0]!.pinned = true
    const pinned = query(catalog)
    assert.equal(pinned.rowsRevision, archived.rowsRevision)
    assert.notDeepEqual(pinned.groups, archived.groups)
    rows[0]!.runtimeModelOverride = true
    rows[0]!.model = 'other/model'
    const override = query(catalog)
    assert.notDeepEqual(override.groups, pinned.groups)
    rows[0]!.thinkingLevel = 'high'
    assert.notDeepEqual(query(catalog).groups, override.groups)
    rows[0]!.cwd = '/b'
    rows[1]!.cwd = '/a'
    const moved = query(catalog)
    const counts = (r: ConversationTreeQueryResult) => r.groups.map(({ key, count }) => [key, count])
    assert.deepEqual(counts(archived), counts(moved))
    assert.notEqual(archived.rowsRevision, moved.rowsRevision)
    assert.throws(() => query({ bucket: 'archived', rowsRevision: archived.rowsRevision }), stale)
  })

  it('checks the reviewed descendant identities under the bulk deletion reservation', async (t) => {
    const k = await useCoreRuntime(t)
    const root = await k.conversations.createConversation({ title: 'Reviewed bulk deletion root' })
    const first = await k.conversations.createConversation({ parentConversationId: root.id })
    const read = async (): Promise<ConversationTreeRow> => {
      const result: ConversationTreeQueryResult = await postOk(k, 'conversations', 'query', { q: `#${root.id}` })
      return result.page!.rows[0]!
    }
    const reviewed = await read()
    assert.equal(reviewed.descendantCount, 1)
    await k.conversations.deleteConversation(first.id)
    const replacement = await k.conversations.createConversation({ parentConversationId: root.id })
    const request = (revision: string | undefined) => ({ ids: [root.id], expectedArchived: false,
      expectedSubtrees: [{ id: root.id, revision }],
    })
    const stale = await postOk(k, 'conversations', 'bulk_delete', request(reviewed.subtreeRevision))
    assert.deepEqual(stale.deleted, [])
    assert.equal(stale.failures[0].code, 'conversation_subtree_changed')
    assert.equal(k.conversations.getConversation(replacement.id).parentConversationId, root.id)
    const current = await read()
    assert.equal(current.descendantCount, reviewed.descendantCount)
    const deleted = await postOk(k, 'conversations', 'bulk_delete', request(current.subtreeRevision))
    assert.deepEqual(deleted.deleted, [root.id])
    assert.throws(() => k.conversations.getConversation(replacement.id), isHelmxError('not_found', 404))
  })

  it('refreshes cached profile labels after a file watcher invalidates the profile catalog', async (t) => {
    const k = await useCoreRuntime(t)
    const root = await k.conversations.createConversation({ tags: [ARCHIVED_TAG] })
    const filters = { bucket: 'archived', groupBy: 'profile', groupsOnly: true, includeOptions: false, q: `#${root.id}` } as const
    const query = (): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', filters)
    const path = join(k.dataDir, 'profiles', root.profileId, 'profile.json')
    assert.notEqual((await query()).groups[0]?.label, 'Renamed from disk')
    writeFileSync(path, JSON.stringify({ name: 'Renamed from disk' }))
    k.profiles.invalidateCache()
    assert.equal((await query()).groups[0]?.label, 'Renamed from disk')
  })

  it('uses registered public directories and keeps archived counts, root filters and options independent of paging', async (t) => {
    const k = await useCoreRuntime(t)
    const pluginId = 'ext:query-directory'
    const directoryKey = `groups:${pluginId}/index`
    const root = await k.conversations.createConversation({ title: 'query-scope live', cwd: k.dataDir })
    mkdirSync(join(k.dataDir, 'child'))
    const child = await k.conversations.createConversation({ title: 'query-scope nested', parentConversationId: root.id, cwd: `${k.dataDir}/child`, ownedBy: 'helmx' })
    const automated = await k.conversations.createConversation({ title: 'query-scope background', ownedBy: 'helmx' })
    const archive = await k.conversations.createConversation({ title: 'query-scope archived', tags: [ARCHIVED_TAG] })
    const archiveChild = await k.conversations.createConversation({ title: 'query-scope archive child', parentConversationId: archive.id })
    await k.conversations.createConversation({ title: 'query-scope hidden archive', tags: [ARCHIVED_TAG], ownedBy: 'helmx' })
    let moveArchiveToLinkedGroup!: () => void
    let renameLinkedGroup!: () => void
    const stopping = deferred<void>()
    const stop = deferred<void>()
    await k.plugins.register(makeTestPlugin(pluginId, (ctx) => {
      const directory = ctx.doc('index', {
        revision: 1,
        groups: [{ id: 'nested/group', label: 'Linked Workspace' }, { id: 'old', label: 'Old Directory', archived: true }],
        byConversation: { [root.id]: 'nested/group', [archive.id]: 'old' },
      }, { public: true })
      moveArchiveToLinkedGroup = () => {
        const before = directory.get()
        directory.set({ ...before, revision: before.revision + 1, byConversation: { ...before.byConversation, [archive.id]: 'nested/group' } })
      }
      renameLinkedGroup = () => directory.update(before => ({
        ...before, revision: before.revision + 1,
        groups: before.groups.map(group => group.id === 'nested/group' ? { ...group, label: 'Renamed workspace' } : group),
      }))
      ctx.service({ id: 'gate', start() {}, async stop() { stopping.resolve(); await stop.promise } })
      ctx.ui.sidebarItem({ id: 'directory', label: 'Directory', target: `screen:${pluginId}/directory`,
        conversationGroups: { doc: 'index', groupParam: 'group', label: 'Group' },
      })
    }))
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', input)
    const scoped = await query({ scope: `${directoryKey}/nested/group`, q: 'query-scope', project: k.dataDir, groupBy: 'profile', limit: 1 })
    assert.equal(scoped.counts.all, 2)
    assert.equal(scoped.groups[0]?.count, 2)
    assert.deepEqual(scoped.options?.sources, { human: 1, automated: 0, archived: 0 })
    assert.deepEqual(scoped.options?.projects, [{ id: k.dataDir, label: basename(k.dataDir) }])
    assert.equal(scoped.page?.rows.length, 1)
    assert.deepEqual((await query({ q: 'linked workspace', groupBy: directoryKey })).groups.map(g => g.key), [`${directoryKey}/nested/group`])
    assert.equal((await query({ q: 'linked workspace', rootsOnly: true, includeDirectoryMatches: false })).page, null)
    assert.deepEqual((await query({ q: `#${root.id}`, rootsOnly: true, scope: `${directoryKey}/nested/group`,
      includeDirectoryMatches: false })).page?.rows.map(row => row.rowId), [root.id])
    assert.equal((await query({ q: `#${archive.id}`, rootsOnly: true, source: 'human' })).page, null)
    assert.equal((await query({ q: `#${automated.id}`, rootsOnly: true, source: 'human' })).page, null)
    assert.equal((await query({ q: 'old directory', bucket: 'archived' })).counts.archived, 0)
    const unlinked = await query({ scope: `${directoryKey}/`, q: 'query-scope', source: 'all' })
    assert.deepEqual(unlinked.page?.rows.map(row => row.rowId), [automated.id])
    assert.equal(unlinked.groups[0]?.key, 'partition:automated')
    assert.equal((await query({ scope: `${directoryKey}/`, q: `#${child.id}` })).counts.all, 0)
    const archived = await query({ q: 'query-scope', bucket: 'archived', source: 'automated', limit: 1 })
    assert.equal(archived.counts.archived, 2)
    assert.equal(archived.counts.all, 1)
    assert.equal(archived.groups[0]?.count, 2)
    assert.equal(archived.page?.rows[0]?.root.id, archive.id)
    const hit = await query({ bucket: 'archived', scope: `${directoryKey}/old`, q: `#${archiveChild.id}` })
    assert.equal(hit.page?.rows[0]?.childMatch?.id, archiveChild.id)
    assert.equal((await query({ bucket: 'archived', q: `#${archiveChild.id}`, rootsOnly: true })).counts.archived, 0)
    assert.equal((await query({ bucket: 'archived', q: `#${archive.id}`, rootsOnly: true })).page?.rows[0]?.root.id, archive.id)
    assert.deepEqual(hit.coverage, { activity: 'native', unavailableDirectories: [] })
    moveArchiveToLinkedGroup()
    assert.equal((await query({ bucket: 'archived', scope: `${directoryKey}/old`, q: `#${archiveChild.id}` })).counts.archived, 0)
    assert.equal((await query({ bucket: 'archived', scope: `${directoryKey}/nested/group`, q: `#${archiveChild.id}` })).counts.archived, 1)
    const unmask = k.stash.addRedaction('query-directory/index')
    try {
      const labelSearch = { q: 'linked workspace', bucket: 'archived' } as const
      assert.equal((await query(labelSearch)).counts.archived, 1)
      renameLinkedGroup()
      assert.equal((await query(labelSearch)).counts.archived, 0)
      assert.equal((await query({ ...labelSearch, q: 'renamed workspace' })).counts.archived, 1)
    } finally { unmask() }
    const scope = { bucket: 'archived', scope: `${directoryKey}/nested/group` } as const
    assert.equal((await query(scope)).counts.archived, 1)
    const disabling = k.plugins.disable(pluginId)
    try {
      await stopping.promise
      await apiErr(k, 'POST', '/api/conversations/query', 400, 'validation_error', scope)
    } finally {
      stop.resolve()
      await disabling
    }
    assert.deepEqual((await query({ q: `#${root.id}` })).options?.directories, [])
    const unreadable = 'ext:query-unreadable'
    await k.plugins.register(makeTestPlugin(unreadable, (ctx) => {
      ctx.doc('private', { revision: 1, groups: [], byConversation: {} })
      ctx.ui.sidebarItem({ id: 'directory', label: 'Directory', target: `screen:${unreadable}/directory`,
        conversationGroups: { doc: 'private', groupParam: 'group', label: 'Private data' },
      })
    }))
    assert.deepEqual((await query({})).coverage.unavailableDirectories, [`groups:${unreadable}/private`])
    await postErr(k, 'conversations', 'query', { scope: `groups:${unreadable}/private/` }, 409, 'conversation_directory_unavailable')
  })

  async function openScopedConversations(t: CleanupRegistrar, project?: (value: { group: string } | null, id?: number) => { group: string } | null) {
    const k = await openTestRuntime(t, { fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-2' }] } })
    const pluginId = 'ext:session-directory'
    const name = 'directory'
    const scope = `groups:${pluginId}/${name}/a`
    const first = await k.conversations.createConversation({})
    const root = await k.conversations.createConversation({})
    const child = await k.conversations.createConversation({ parentConversationId: root.id })
    let move!: (id: number, groupId?: string) => void
    await k.plugins.register(makeTestPlugin(pluginId, ctx => {
      ctx.doc(name, { revision: 1, groups: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, { public: true })
      const member = ctx.sessionDoc<{ group: string } | null>('members', null, { public: true, project })
      move = (id, group) => { if (group) member.set(id, { group }); else member.delete(id) }
      ctx.ui.sidebarItem({ id: name, label: 'Directory', target: `screen:${pluginId}/directory`, conversationGroups: {
        doc: name, membershipDoc: 'members', membershipField: 'group', groupParam: 'group', label: 'Group',
      } })
    }))
    return { k, pluginId, name, scope, first, root, child, move }
  }

  it('rechecks root scope before applying or clearing model and thinking overrides', async t => {
    const { k, root, child, scope, move } = await openScopedConversations(t)
    const path = `/api/conversations/${child.id}`
    move(root.id, 'a')
    const selected = await expectApi(k, 'PATCH', path, { model: 'faux/faux-2', thinkingLevel: 'high', expectedScope: scope })
    assert.equal(selected.modelOverride, 'faux/faux-2')
    await assertThinking(k, child.id, 'high', 'high')
    await apiErr(k, 'PATCH', path, 400, 'validation_error', { thinkingLevel: 'low', title: 'extra', expectedScope: scope })
    const barrier = pauseLookup(t, k, 'conversation', child.id)
    const changing = apiErr(k, 'PATCH', path, 409, 'conversation_scope_changed', { model: 'faux/faux-1', thinkingLevel: 'low', expectedScope: scope })
    try {
      await Promise.race([barrier.entered, changing])
      move(root.id, 'b')
    } finally { barrier.release() }
    await changing
    assert.equal(k.conversations.getConversation(child.id).modelOverride, 'faux/faux-2')
    await assertThinking(k, child.id, 'high', 'high')
    move(root.id, 'a')
    await postOk(k, 'conversations', 'update', { conversationId: child.id, thinkingLevel: null, expectedScope: scope })
    assert.equal(k.conversations.getConversation(child.id).thinkingLevelOverride, undefined)
    const cleared = await expectApi(k, 'PATCH', path, { model: null, expectedScope: scope })
    assert.equal(cleared.modelOverride, undefined)
  })

  it('rejects stale artifact uploads before writing and removes only the unregistered file if the root moves during upload', async t => {
    const { k, root, child, scope, move } = await openScopedConversations(t)
    const path = `/api/conversations/${child.id}/artifacts?expectedScope=`
    const body = { name: 'report.txt', contentBase64: 'YWJj' }
    move(root.id, 'b')
    const previous = path + encodeURIComponent(scope.slice(0, -1) + 'b')
    const kept = await expectApi(k, 'POST', previous, body, 201)
    const files = await k.artifacts.listFiles(child.id)
    move(root.id, 'a')
    const rename = fsp.rename
    let written = 0
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (src, dest) => {
      await rename(src, dest)
      if (String(dest).endsWith('-report.txt')) {
        written++
        move(root.id, 'b')
      }
    })
    try {
      await apiErr(k, 'POST', previous, 409, 'conversation_scope_changed', body)
      assert.equal(written, 0)
      await apiErr(k, 'POST', path + encodeURIComponent(scope), 409, 'conversation_scope_changed', body)
      assert.equal(written, 1)
    } finally { spy.mockRestore() }
    assert.deepEqual(await k.artifacts.listFiles(child.id), files)
    assert.deepEqual((await k.artifacts.list(child.id)).map(item => item.id), [kept.id])
    assert.equal(await k.artifacts.readContent(kept.id), 'abc')

    move(root.id, 'a')
    const response = await handleApi(new Request(`http://hub${path}${encodeURIComponent(scope)}&name=photo.bin`, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([255, 0, 1]),
    }), k, undefined, { authKind: 'user' })
    assert.equal(response.status, 201)
    const uploaded = await response.json() as { id: string }
    assert.deepEqual([...await k.artifacts.readBuffer(uploaded.id)], [255, 0, 1])
  })

  it('projects batch memberships per root while scope checks keep the authoritative group', async t => {
    let visibleId: number
    const { k, pluginId, name, first, root, child, move, scope } = await openScopedConversations(t,
      (value, id) => value && id === visibleId ? { group: 'visible' } : null)
    visibleId = first.id
    move(first.id, 'b')
    move(root.id, 'a')
    const input = { pluginId, name, conversationIds: [first.id, root.id, child.id] }
    const expected = { items: [
      { conversationId: first.id, status: 'known', groupId: 'visible' },
      { conversationId: root.id, status: 'known', groupId: null },
      { conversationId: child.id, status: 'child' },
    ] }
    assert.deepEqual(await expectApi(k, 'POST', '/api/plugins/group-memberships', input), expected)
    assert.deepEqual(await postOk(k, 'plugins', 'group_memberships', input), expected)
    assert.equal(k.plugins.conversationGroupMembershipReader(pluginId, name)?.(root.id), 'a')
    await expectApi(k, 'PATCH', `/api/conversations/${root.id}`, { model: 'faux/faux-2', expectedScope: scope })
  })

  it('reads session-backed memberships by ID and rechecks group scope at mutation admission', async t => {
    const { k, pluginId, name, scope, first, root, child, move } = await openScopedConversations(t)
    const read = (conversationIds: number[]) => expectApi(k, 'POST', '/api/plugins/group-memberships', { pluginId, name, conversationIds })
    assert.deepEqual(await read([root.id, child.id, Number.MAX_SAFE_INTEGER]), { items: [
      { conversationId: root.id, status: 'known', groupId: null },
      { conversationId: child.id, status: 'child' },
      { conversationId: Number.MAX_SAFE_INTEGER, status: 'missing' },
    ] })
    await apiErr(k, 'POST', '/api/plugins/group-memberships', 400, 'validation_error', { pluginId, name, conversationIds: [root.id, root.id] })
    const query = () => k.queryConversationTrees({ scope, q: `#${child.id}` })
    const unscoped = () => k.queryConversationTrees({ q: `#${root.id}` })
    const beforeMove = await unscoped()
    assert.equal((await query()).page, null)
    move(root.id, 'a')
    const moved = await unscoped()
    assert.equal(beforeMove.rowsRevision, moved.rowsRevision)
    assert.notEqual(beforeMove.groups[0]?.projectionRevision, moved.groups[0]?.projectionRevision)
    assert.deepEqual((await query()).page?.rows.map(row => [row.root.id, row.rowId]), [[root.id, child.id]])
    assert.deepEqual(await postOk(k, 'plugins', 'group_memberships', { pluginId, name, conversationIds: [root.id] }), {
      items: [{ conversationId: root.id, status: 'known', groupId: 'a' }],
    })

    const patchBarrier = createBarrier(t)
    const gate = k.conversations.withMutationGate(root.id, () => patchBarrier.wait())
    await patchBarrier.entered
    const updating = vi.spyOn(k.conversations, 'updateConversation')
    const lookup = vi.spyOn(harnessOf(k), 'conversation')
    t.onTestFinished(() => { updating.mockRestore(); lookup.mockRestore() })
    const archive = apiErr(k, 'PATCH', `/api/conversations/${root.id}`, 409, 'conversation_scope_changed', { tags: [ARCHIVED_TAG], expectedScope: scope })
    try {
      await waitFor(() => updating.mock.calls.length === 1)
      move(root.id, 'b')
    } finally { patchBarrier.release() }
    await gate
    await archive
    assert.ok(!k.conversations.getConversation(root.id).tags.includes(ARCHIVED_TAG))
    const scopeB = `groups:${pluginId}/${name}/b`
    const archived = await expectApi(k, 'PATCH', `/api/conversations/${root.id}`, { tags: [ARCHIVED_TAG], expectedScope: scopeB })
    assert.ok(archived.tags.includes(ARCHIVED_TAG))
    assert.equal(lookup.mock.calls.length, 0)
    lookup.mockRestore()
    await expectApi(k, 'PATCH', `/api/conversations/${root.id}`, { tags: [], expectedScope: scopeB })
    assert.equal((await query()).page, null)
    const update = await expectApi(k, 'PATCH', `/api/conversations/${child.id}`, { unread: false, expectedScope: scopeB })
    assert.equal(update.id, child.id)
    await apiErr(k, 'PATCH', `/api/conversations/${child.id}`, 409, 'conversation_scope_changed', { unread: false, expectedScope: [scopeB, scope] })
    await apiErr(k, 'DELETE', `/api/conversations/${child.id}`, 409, 'conversation_scope_changed', { expectedScope: scope })

    const leaf = await k.conversations.createConversation({ parentConversationId: root.id })
    const childDeletion = pauseLookup(t, k, 'conversation', leaf.id)
    const deletingChild = expectApi(k, 'DELETE', `/api/conversations/${leaf.id}`, { expectedScope: scopeB })
    try {
      await childDeletion.entered
      assert.throws(() => move(root.id, 'a'), isHelmxError('conversation_scope_reserved', 409))
      assert.throws(() => move(root.id), isHelmxError('conversation_scope_reserved', 409))
    } finally { childDeletion.release() }
    await deletingChild
    move(root.id, 'a')
    move(first.id, 'a')
    const deleteBarrier = pauseLookup(t, k, 'conversation', first.id)
    const deleting = expectApi(k, 'POST', '/api/conversations/bulk-delete', { ids: [first.id, root.id], expectedScope: scope })
    try {
      await deleteBarrier.entered
      assert.throws(() => move(first.id, 'b'), isHelmxError('conversation_scope_reserved', 409))
      move(root.id, 'b')
    } finally { deleteBarrier.release() }
    const result = await deleting
    assert.deepEqual(result.deleted, [first.id])
    assert.deepEqual(result.failures.map(({ id, code }: { id: number; code: string }) => [id, code]), [[root.id, 'conversation_scope_changed']])
    assert.equal(k.conversations.getConversation(child.id).parentConversationId, root.id)
    move(root.id)
    assert.deepEqual(await read([root.id]), { items: [{ conversationId: root.id, status: 'known', groupId: null }] })
    move(root.id, 'a')
    await k.plugins.disable(pluginId)
    assert.throws(() => k.plugins.assertConversationGroupScope(root.id, scope), isHelmxError('conversation_scope_changed', 409))
    await apiErr(k, 'POST', '/api/plugins/group-memberships', 409, 'conversation_directory_unavailable', { pluginId, name, conversationIds: [root.id] })
  })

  it('selects direct roots from metadata and reads only active members for tree facts', () => {
    const rows = [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2, parentConversationId: 1 }),
      makeConversationSummary({ id: 3, status: 'error', lastError: 'failed' })]
    const source = conversationTreeFixture(rows)
    const read = vi.fn(source.read), redact = (value: string) => value
    const input = { selectionOnly: true, groupKey: 'bucket:needs_attention' } as const
    const prepared = prepareConversationTreeQuery(input, 'test', 1)
    const index = indexConversationTreeQuery(prepared, {
      conversations: { ...source, read }, profiles: [], activePlugins: new Set(), redact,
      directories: { directories: new Map(), unavailableDirectories: new Set() },
      pendingAskConversationIds: new Set([1]),
    })
    const result = readConversationTreeQuery(input, prepared, index, { bootId: 'test', seq: 1, read, redact })
    assert.deepEqual(read.mock.calls, [[3]])
    assert.deepEqual(result.page?.selection?.map(hit => [hit.root?.id, hit.root?.status, hit.descendantCount]), [[3, 'error', 0], [1, 'idle', 1]])
  })

  it('protects the unread parent while a child approval is flushing before its tracker update', async t => {
    const k = await useCoreRuntime(t)
    const child = await k.conversations.createConversation({ title: 'review', parentConversationId: 1 })
    await k.conversations.updateConversation(1, { unread: true })
    const query = () => k.queryConversationTrees({})
    assert.equal((await query()).counts.unread_done, 1)
    const gate = deferred<void>()
    const flush = k['store'].flushPublic.bind(k['store'])
    const paused = vi.spyOn(k['store'], 'flushPublic').mockImplementationOnce(async () => { await gate.promise; await flush() })
    const approval = k.asks.createAsk({ id: 'pending-review', conversationId: child.id, kind: 'approval', title: 'Confirm', inputSchema: { type: 'object' } })
    try {
      await waitFor(() => k.asks.pendingCount(child.id) === 1)
      assert.equal(k.conversations.getConversation(child.id).pendingAskCount, 0)
      assert.equal(k.conversations.isConversationBusy(child.id), true)
      const pending = await query()
      assert.equal(pending.counts.needs_attention, 1)
      assert.equal(pending.counts.unread_done, 0)
      const row = pending.page!.rows[0]!
      assert.equal(row.hasWaiting, true)
      assert.equal(row.waitingConversationId, child.id)
      assert.equal(row.targetConversationId, child.id)
      assert.deepEqual(row.attentionIds, [child.id])
      await apiErr(k, 'PATCH', '/api/conversations/1', 409, 'conversation_result_not_ready', { unread: false })
      assert.equal(k.conversations.getConversation(1).unread, true)
    } finally {
      paused.mockRestore()
      gate.resolve()
      await waitFor(() => k.conversations.getConversation(child.id).pendingAskCount === 1)
      await k.asks.cancelAsk('pending-review')
      await approval
    }
    assert.equal(k.conversations.isConversationBusy(child.id), false)
    assert.equal((await query()).counts.unread_done, 1)
    await expectApi(k, 'PATCH', '/api/conversations/1', { unread: false })
  })

  it('reclassifies cached roots when public workbench activity changes', async (t) => {
    const k = await useCoreRuntime(t)
    const root = await k.conversations.createConversation({ title: 'overview root' })
    const child = await k.conversations.createConversation({ title: 'overview child', parentConversationId: root.id })
    await k.conversations.updateConversation(root.id, { unread: true })
    let setBadge!: (tone: 'accent' | 'neutral') => void
    await k.plugins.register(makeTestPlugin('ext:overview-facts', ctx => {
      const badge = ctx.doc('progress', { sessions: { [child.id]: { count: 0, tone: 'neutral' as string } } }, { public: true })
      setBadge = tone => badge.set({ sessions: { [child.id]: { count: 0, tone } } })
      ctx.ui.workbenchPanel({ id: 'progress', label: 'Progress', badge: { doc: 'progress', byConversationField: 'sessions' } })
    }))
    const query = (input: ConversationTreeQuery): Promise<ConversationTreeQueryResult> => expectApi(k, 'POST', '/api/conversations/query', input)
    const request = { q: `#${root.id}`, rootsOnly: true }
    const unread = await query(request)
    assert.equal(unread.groups[0]?.key, 'bucket:unread_done')
    setBadge('accent')
    const running = await query(request)
    assert.equal(running.counts.running, 1)
    assert.equal(running.page?.rows[0]?.backgroundActive, true)
    assert.equal(running.page?.rows[0]?.activeSourceId, child.id)
    assert.equal(running.page?.rows[0]?.activeDescendantCount, 1)
    assert.notEqual(running.rowsRevision, unread.rowsRevision)
    const markRead = { unread: false, expectedStateSeq: unread.page!.rows[0]!.root.stateChangeSeq }
    await apiErr(k, 'PATCH', `/api/conversations/${root.id}`, 409, 'conversation_result_not_ready', markRead)
    assert.ok(k.conversations.getConversation(root.id).unread)
    const hits = await query({ q: 'overview', anchorRowId: child.id, limit: 1 })
    assert.equal(hits.counts.running, 2)
    assert.equal(hits.page?.rows[0]?.childMatch?.id, child.id)
    assert.equal(hits.page?.rows[0]?.childBackgroundActive, true)
    setBadge('neutral')
    await apiErr(k, 'POST', '/api/conversations/query', 409, 'conversation_query_rows_changed', { ...request, rowsRevision: running.rowsRevision })
    assert.equal((await query(request)).groups[0]?.key, 'bucket:unread_done')
    setBadge('accent')
    assert.equal((await query(request)).counts.running, 1)
    await k.plugins.disable('ext:overview-facts')
    assert.equal((await query(request)).groups[0]?.key, 'bucket:unread_done')
    await expectApi(k, 'PATCH', `/api/conversations/${root.id}`, markRead)
    assert.equal((await query(request)).groups[0]?.key, 'bucket:idle')
  })

  it('projects native attention, viewed completions, date groups and surviving ancestry from the same tree facts', () => {
    const now = Date.parse('2027-01-02T02:00:00Z')
    const yesterday = Date.parse('2026-12-31T20:00:00Z')
    const summaries = [
      { id: 10, status: 'done', unread: true, touchedAt: now, updatedAt: now },
      { id: 11, parentConversationId: 10, status: 'working', quiet: true, doing: 'internal progress', runStartedAt: now - 5000, updatedAt: now },
      { id: 12, status: 'done', unread: true, touchedAt: now, updatedAt: now },
      { id: 20, title: 'shared root', touchedAt: yesterday, updatedAt: now },
      { id: 21, parentConversationId: 20, title: 'shared working', status: 'working', doing: 'public progress', runStartedAt: now - 1000, touchedAt: now, updatedAt: now },
      { id: 22, parentConversationId: 20, status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 2000, stateChangeSeq: 19, updatedAt: now },
      { id: 23, parentConversationId: 20, title: 'shared failure', status: 'error', lastError: 'child failure', touchedAt: yesterday, updatedAt: now },
      { id: 30, contextUsage: { tokens: null, compacting: true }, touchedAt: yesterday, updatedAt: yesterday },
      { id: 40, parentConversationId: 999, touchedAt: yesterday, updatedAt: yesterday },
      { id: 50, profileId: 'hidden', title: 'hidden conversation' },
      { id: 70, ownedBy: 'helmx', status: 'error', nodeId: 'remote' },
    ] satisfies Array<Partial<ConversationSummary>>
    const conversations = summaries.map(makeConversationSummary)
    const byId = new Map(conversations.map(c => [c.id, c]))
    const query = (input: ConversationTreeQuery) => {
      const bootId = 'fixture'
      const redact = (text: string) => text
      const prepared = prepareConversationTreeQuery(input, bootId, now)
      const index = indexConversationTreeQuery(prepared, {
        conversations: conversationTreeFixture(conversations), profiles: [{ id: 'hidden', name: 'Hidden', managedByPlugin: 'ext:disabled' }],
        activePlugins: new Set(), directories: { directories: new Map(), unavailableDirectories: new Set() }, redact,
      })
      return readConversationTreeQuery(input, prepared, index, { bootId, seq: 9, read: id => byId.get(id), redact })
    }
    const attention = query({})
    assert.deepEqual(attention.groups.map(g => [g.key, g.count]), [
      ['bucket:unread_done', 1], ['bucket:needs_attention', 1], ['bucket:running', 2], ['bucket:idle', 1],
    ])
    const card = query({ groupKey: 'bucket:needs_attention' }).page?.rows[0]
    assert.equal(card?.root.id, 20)
    assert.equal(card?.representative.id, 23)
    assert.equal(card?.activeSourceId, 21)
    assert.equal(card?.activeSource?.doing, 'public progress')
    assert.equal(card?.runningSince, now - 1000)
    assert.equal(card?.waitingSince, now - 2000)
    assert.equal(attention.groups.find(group => group.key === 'bucket:unread_done')?.unreadRootCount, 1)
    assert.equal(attention.options?.automatedNeedsAttention, 1)
    assert.equal(query({ nodeId: 'local', q: '#20' }).options?.automatedNeedsAttention, 1)
    assert.equal(card?.targetConversationId, 22)
    assert.equal(card?.targetStateChangeSeq, 19)
    assert.deepEqual(card?.ancestorPath.map(a => a.id), [20])
    assert.equal(query({ q: '#20' }).page?.rows[0]?.hasError, true)
    const rootMatch = query({ q: '#20', rootsOnly: true }).page?.rows[0]
    assert.deepEqual([rootMatch?.hasError, rootMatch?.hasWaiting, rootMatch?.representative.id, rootMatch?.targetConversationId], [true, true, 23, 20])
    for (const q of ['#22', '#40', 'child failure']) assert.equal(query({ q, rootsOnly: true }).page, null)
    assert.equal(query({ profileId: 'assistant', groupKey: 'bucket:needs_attention' }).page?.rows[0]?.targetConversationId, 20)
    assert.equal(query({ viewedConversationIds: [12] }).counts.unread_done, 0)
    const first = query({ bucket: 'running', limit: 1 })
    const next = query({ bucket: 'running', groupKey: first.page!.groupKey, after: first.page!.nextCursor, limit: 1 })
    const live = first.page!.rows[0]!
    assert.equal(live.root.id, 10)
    assert.equal(live.runningSince, now - 5000)
    assert.equal(live.activeSourceId, 11)
    assert.equal(live.root.unread, true)
    assert.equal(live.representative.doing, undefined)
    assert.equal(next.page?.nextCursor, undefined)
    assert.equal(query({ q: 'internal progress' }).page, null)
    assert.deepEqual(query({ q: 'child failure' }).page?.rows.map(row => row.rowId), [23])
    assert.equal(query({ q: '#50' }).counts.all, 0)
    const orphan = query({ q: '#40', groupKey: 'bucket:idle', selectionOnly: true }).page!.selection![0]!
    assert.equal(orphan.rowId, 40)
    assert.ok(!('root' in orphan))
    assert.equal(orphan.subtreeRevision, undefined)
    const projects = [makeConversationSummary({ id: 60, cwd: 'none' }), makeConversationSummary({ id: 61, cwd: ' ' })]
    const projectView = prepareConversationTreeQuery({ groupBy: 'project' }, 'fixture', now)
    const projectIndex = indexConversationTreeQuery(projectView, {
      conversations: conversationTreeFixture(projects), profiles: [], activePlugins: new Set(),
      directories: { directories: new Map(), unavailableDirectories: new Set() }, redact: text => text,
    })
    assert.deepEqual(projectIndex.metadata.groups.map(group => [group.key, group.count]), [['project', 1], ['project:none', 1]])
    const compacting = next.page?.rows[0]
    assert.equal(compacting?.root.id, 30)
    assert.equal(compacting?.compacting, true)
    const dates = query({ groupBy: 'date', timeZone: 'America/Los_Angeles', anchorRowId: 40 })
    assert.deepEqual(dates.groups.map(group => [group.key, group.count]), [['date:today', 2], ['date:yesterday', 3]])
    assert.deepEqual(query({ q: 'shared' }).page?.rows.map(row => row.rowId), [20, 21, 23])
    const search = { groupBy: 'date', timeZone: 'America/Los_Angeles', q: 'shared' }
    assert.deepEqual(query({ ...search, groupKey: 'date:today' }).page?.rows.map(row => row.rowId), [21])
    assert.deepEqual(query({ ...search, groupKey: 'date:yesterday' }).page?.rows.map(row => row.rowId), [20, 23])
    assert.equal(dates.page?.groupKey, 'date:yesterday')
    assert.deepEqual(dates.page?.rows.find(row => row.rowId === 40)?.ancestorPath, [])
  })

  it('routes the overview query through the read gate and masks searchable secrets on every surface', async (t) => {
    const k = await useCoreRuntime(t)
    const secret = 'query-fixture-private-token'
    const conversation = await k.conversations.createConversation({ title: `visible ${secret}`, tags: [secret], ownedBy: 'helmx' })
    k.stash.addRedaction(secret)
    const input = { q: `#${conversation.id}`, source: 'all' } as const
    const direct = await k.plugins.invokeAction('core:conversations', 'query', input, { conversationId: 1 }, { surface: 'run_action', intent: 'query' }) as ConversationTreeQueryResult
    assert.equal(direct.page?.rows[0]?.rowId, conversation.id)
    assert.ok(!JSON.stringify(direct).includes(secret))
    const batch = await k.queryConversationTrees({ ...input, groupKey: direct.page!.groupKey, selectionOnly: true })
    assert.equal(batch.page!.selection![0]!.root!.ownedBy, 'helmx')
    assert.deepEqual(batch.page!.selection![0]!.root!.tags, direct.page!.rows[0]!.root.tags)
    assert.ok(!JSON.stringify(batch).includes(secret))
    const tool = await runActionTool(k, { actionId: 'core:conversations.query', input: { ...input, q: secret } }, 1)
    assert.equal(tool.isError, undefined)
    assert.equal((JSON.parse(tool.text) as ConversationTreeQueryResult).counts.all, 0)

    const { token } = await k.auth.setup('query-fixture-password')
    const handler = createHubHandler(k)
    const call = (path: string, body: object, bearer?: string) => handler(new Request(`http://hub${path}`, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(bearer && { authorization: `Bearer ${bearer}` }) },
    }))
    const path = '/api/conversations/query', action = `${actionPath('conversations', 'query')}?intent=query`
    assert.equal((await call(path, input)).status, 401)
    const restricted = k.processTokens.createScopedProcessToken({ nodeId: 'local', conversationId: 1, principal: 'query-restricted', allowActions: ['core:conversations.list'] })
    const allowed = k.processTokens.createScopedProcessToken({ nodeId: 'local', conversationId: 1, principal: 'query-allowed', allowActions: ['core:conversations.query'] })
    t.onTestFinished(() => { restricted.dispose(); allowed.dispose() })
    assert.equal((await call(path, input, allowed.token)).status, 403)
    assert.equal((await call(action, { input }, restricted.token)).status, 403)
    const managed = await call(path, input, k.processToken)
    assert.equal(managed.status, 200)
    assert.deepEqual((await managed.json() as ConversationTreeQueryResult).page, direct.page)
    const agent = k.processTokenForScope({ nodeId: 'local', conversationId: 1 })
    const ungranted = await call(action, { input }, allowed.token)
    assert.equal(ungranted.status, 200)
    assert.equal((await ungranted.json() as ConversationTreeQueryResult).counts.all, 0)
    const directory = join(k.dataDir, 'resource-access')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [
      { id: 'service:query-allowed', groups: [], grants: [{ scope: conversationResource(conversation.id), role: 'Viewer' }] },
    ] }))
    for (const response of [await call(path, input, token), await call(path, input, agent), await call(action, { input }, allowed.token)]) {
      const result = await response.json() as ConversationTreeQueryResult
      assert.equal(response.status, 200, JSON.stringify(result))
      assert.deepEqual(result.page, direct.page)
    }
  })

  it('shares content protection activation and cross-conversation approvals across callers', async (t) => {
    const k = await useCoreRuntime(t)
    const protector = 'ext:content-protection-fixture'
    const ordinary = 'ext:ordinary-fixture'
    let protectionHost!: HelmxHostApi
    let ordinaryHost!: HelmxHostApi
    let channel!: HumanChannelHandle
    await k.plugins.register(makeTestPlugin(protector, (ctx) => {
      protectionHost = ctx.host
      ctx.provide<ContentProtection>(CONTENT_PROTECTION_CAPABILITY_ID, {
        capture: (_id, text) => text,
        request: () => { throw new Error('Unexpected model request') },
        authorize: async () => { throw new Error('Unexpected content authorization') },
      })
    }, { protectsContent: true, enabledByDefault: false }), { enabled: false })
    await k.plugins.register(makeTestPlugin(ordinary, (ctx) => {
      ordinaryHost = ctx.host
      channel = ctx.humanChannel({ label: 'Human decisions' })
    }))
    const { id: callerId } = await k.conversations.createConversation()
    const { token: userToken } = await k.auth.setup('content-protection-user')
    const processHandle = k.processTokens.createProcessToken()
    t.onTestFinished(() => processHandle.dispose())
    const handler = createHubHandler(k)
    const processToken = processHandle.tokenForScope({ nodeId: 'local', conversationId: callerId })
    const request = (path: string, token?: string, body?: unknown) => new Request(`http://hub${path}`, {
      method: 'POST',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    async function expectPost(path: string, token: string, body: unknown, status: number, code?: string) {
      const response = await handler(request(path, token, body))
      assert.equal(response.status, status, path)
      if (code !== undefined) assert.equal((await response.json() as { error: { code: string } }).error.code, code, path)
    }
    for (const op of ['enable', 'disable'] as const) {
      const input = { id: protector, ...(op === 'disable' ? { force: true } : {}) }
      const path = `/api/plugins/${encodeURIComponent(protector)}/${op}${op === 'disable' ? '?force=1' : ''}`
      const action = actionPath('plugins', op)
      const direct = op === 'disable' ? { force: true } : undefined
      const tool = await runActionTool(k, { actionId: `core:plugins.${op}`, input }, callerId)
      assert.equal(tool.isError, undefined, tool.text)
      assert.equal(k.plugins.get(protector)?.enabled, op === 'enable')
      const reverse = op === 'enable' ? 'disable' : 'enable'
      await ordinaryHost.invokeAction('core:plugins', reverse, { id: protector })
      await expectPost(path, processHandle.token, direct, 200)
      await expectPost(actionPath('plugins', reverse), userToken, { input: { id: protector } }, 200)
      await expectPost(action, processToken, { input }, 200)
      assert.equal(k.plugins.get(protector)?.enabled, op === 'enable')
    }
    await expectPost(actionPath('plugins', 'enable'), userToken, { input: { id: protector } }, 200)

    async function createApproval(host: HelmxHostApi, ownerPluginId: string, id: string) {
      const result = host.createAsk({
        id, ownerPluginId, conversationId: 1, kind: 'approval', title: 'Authorize operation?',
        inputSchema: { type: 'object', additionalProperties: false },
        decisions: [{ value: 'allow', label: 'Allow', validateAnswers: true }],
      })
      void result.catch(() => {})
      await waitFor(() => k.asks.getAsk(id)?.status === 'pending')
      return { result }
    }
    const reply = { decision: 'allow', answers: {} }
    const answered = (id: string): AskResult => ({ id, status: 'answered', ...reply })
    const answerPath = actionPath('asks', 'answer')
    const id = 'protected-approval'
    const { result } = await createApproval(protectionHost, protector, id)
    const answer = (caller: number) => runActionTool(k, { actionId: 'core:asks.answer', input: { id, ...reply } }, caller)
    assert.equal((await answer(1)).isError, true)
    assert.equal(k.asks.getAsk(id)?.status, 'pending')
    assert.equal((await answer(callerId)).isError, undefined)
    assert.deepEqual(await result, answered(id))

    for (const [askId, decide] of [
      ['protected-process', (askId: string) => expectPost(answerPath, processToken, { input: { id: askId, ...reply } }, 200)],
      ['protected-http', (askId: string) => expectPost(`/api/asks/${askId}/answer`, userToken, reply, 200)],
      ['protected-channel', (askId: string) => channel.answerAsk(1, askId, reply)],
    ] as const) {
      const { result } = await createApproval(protectionHost, protector, askId)
      await decide(askId)
      assert.deepEqual(await result, answered(askId))
    }
    const byTool = await createApproval(ordinaryHost, ordinary, 'ordinary-tool')
    assert.equal((await runActionTool(k, { actionId: 'core:asks.answer', input: { id: 'ordinary-tool', ...reply } }, callerId)).isError, undefined)
    assert.deepEqual(await byTool.result, answered('ordinary-tool'))
    const byProcess = await createApproval(ordinaryHost, ordinary, 'ordinary-process')
    await expectPost(`/api/asks/ordinary-process/answer`, processToken, reply, 200)
    assert.deepEqual(await byProcess.result, answered('ordinary-process'))
  })

  it('reports verified request authentication and accepts only device digests through the node action', async t => {
    const k = await useCoreRuntime(t)
    const status = async () => JSON.parse((await runActionTool(k, { actionId: 'core:auth.status', input: {} }, 1)).text)
    assert.deepEqual(await status(), { configured: false, authenticated: false })
    const { token } = await k.auth.setup('account-status-test')
    assert.deepEqual(await status(), { configured: true, authenticated: false })
    const response = await createHubHandler(k)(new Request(`http://hub${actionPath('auth', 'status')}`, {
      method: 'POST', body: JSON.stringify({ input: {} }), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { configured: true, authenticated: true })
    const nodeId = 'prepared'
    for (const input of [{ nodeId }, { nodeId, tokenDigest: 'invalid' }, { nodeId, token: 'invalid' }]) {
      assert.equal((await runActionTool(k, { actionId: 'core:nodes.issue', input }, 1)).isError, true)
    }
    assert.equal(k.nodes.hasNode(nodeId), false)
    const issued = await runActionTool(k, { actionId: 'core:nodes.issue', input: { nodeId, tokenDigest: 'a'.repeat(64) } }, 1)
    assert.deepEqual(JSON.parse(issued.text), { nodeId, changed: true })
    assert.equal(k.nodes.nodeDigestOf(nodeId), 'a'.repeat(64))
  })

  it('registers all core action domains, excludes core:* from /api/plugins, enforces discovery/CLI/prompt hiding', async (t) => {
    const k = await useCoreRuntime(t)
    const pluginsBody = (await expectApi(k, 'GET', '/api/plugins')) as Array<{ id: string }>
    assert.ok(Array.isArray(pluginsBody) && !pluginsBody.some((p) => p.id.startsWith('core:')))
    assert.equal(k.plugins.list().some((p) => p.id.startsWith('core:')), false)
    assert.equal(k.plugins.listManifests().some((m) => m.id.startsWith('core:')), false)

    const coreManifests = k.plugins.listActions().filter((m) => m.pluginId.startsWith('core:'))
    assert.deepEqual([...new Set(coreManifests.map((m) => m.pluginId))].sort(), [
      'core:asks', 'core:auth', 'core:conversations', 'core:models', 'core:nodes', 'core:omnibox', 'core:plugins',
      'core:preferences', 'core:profiles', 'core:providers', 'core:skills', 'core:templates',
    ])
    const idsOf = (pid: string) => coreManifests.filter((m) => m.pluginId === pid).map((m) => m.id)
    assert.deepEqual(idsOf('core:auth'), ['status'])
    assert.deepEqual(idsOf('core:templates'), ['list', 'save', 'delete'])
    assert.deepEqual(idsOf('core:profiles'), ['list', 'get', 'read_resource', 'create', 'update', 'delete'])
    assert.deepEqual(idsOf('core:models'), ['list', 'providers', 'refresh', 'test', 'override_counts', 'default_get', 'default', 'filter'])
    assert.deepEqual(idsOf('core:providers'), ['list', 'set'])
    assert.deepEqual(idsOf('core:omnibox'), ['search', 'suggest'])
    assert.deepEqual(idsOf('core:plugins'), [
      'list', 'config_catalog', 'manifest', 'doc', 'group_memberships', 'config_get', 'doctor', 'config_set', 'enable', 'disable', 'reload', 'rescan',
      'install', 'update', 'remove',
    ])
    assert.ok((coreManifests.find((m) => m.pluginId === 'core:plugins' && m.id === 'doctor')!.inputSchema.properties as Record<string, unknown>).target)
    assert.equal(coreManifests.find((m) => m.pluginId === 'core:plugins' && m.id === 'manifest')!.inputSchema.required, undefined)

    const skillActions = coreManifests.filter((m) => m.pluginId === 'core:skills')
    assert.deepEqual(skillActions.map((m) => m.id), ['list', 'catalog', 'read', 'save', 'delete'])
    for (const a of skillActions) assert.equal(a.scope, undefined)

    const coreCliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)
    for (const m of coreManifests) {
      assert.equal(m.exposeToPrompt, false)
      assert.equal(m.cli?.hidden, undefined)
      assert.ok(Array.isArray(m.cli?.command) && m.cli!.command!.length > 0)
      const joined = m.cli!.command!.join(' ')
      assert.ok(coreCliPathSet.has(joined), `${m.pluginId}.${m.id} cli.command "${joined}" not in CORE_CLI_COMMAND_PATHS`)
      assert.equal(actionCliCommand(m), `helmx ${joined}`)
    }

    const qualified = new Set(coreManifests.map((m) => `${m.pluginId}.${m.id}`))
    for (const forbidden of ['core:credentials.set', 'core:credentials.delete', 'core:auth.setup', 'core:auth.login', 'core:env.exec']) {
      assert.equal(qualified.has(forbidden), false)
    }
    assert.equal(coreManifests.some((m) => m.pluginId === 'core:credentials' || m.pluginId === 'core:env'), false)

    // Discovery via run_action for both root and child helmx sessions
    const child = await k.conversations.createConversation({ title: 'child-subagent', parentConversationId: 1, ownedBy: 'helmx' })
    for (const [cid, expected] of [
      [1, ['core:conversations.search', 'core:profiles.list', 'core:models.default_get', 'core:plugins.config_get', 'core:nodes.endpoints', 'core:nodes.dirs', 'core:nodes.remove', 'core:asks.answer', 'core:skills.list', 'core:skills.catalog', 'core:skills.read', 'core:skills.save', 'core:skills.delete', 'core:conversations.runtime_model', 'core:conversations.bulk_delete']],
      [child.id, ['core:conversations.search', 'core:nodes.remove', 'core:plugins.enable', 'core:asks.answer', 'core:asks.cancel', 'core:skills.list', 'core:skills.read', 'core:skills.save', 'core:skills.delete']],
    ] as const) {
      const listed = await runActionTool(k, { discover: true, pluginId: 'core:' }, cid)
      assert.equal(listed.isError, undefined)
      const items = JSON.parse(listed.text) as Array<{ actionId: string; idempotent?: boolean }>
      const ids = new Set(items.map((i) => i.actionId))
      for (const id of expected) assert.ok(ids.has(id), `missing ${id}`)
      for (const key of ['auth.status', 'nodes.issue', 'providers.list', 'providers.set', 'plugins.install', 'plugins.update', 'plugins.remove', 'omnibox.search', 'omnibox.suggest']) {
        const action = items.find(item => item.actionId === `core:${key}`)
        assert.ok(action, `missing core:${key}`)
        assert.equal(action.idempotent === true, ['auth.status', 'providers.list', 'omnibox.search', 'omnibox.suggest'].includes(key))
      }
      if (cid === 1) {
        const defGet = items.find((i) => i.actionId === 'core:models.default_get')!
        assert.equal(defGet.idempotent, true)
        assert.equal(Object.hasOwn(defGet, 'cli'), false)
        assert.equal(items.find((i) => i.actionId === 'core:nodes.endpoints')!.idempotent, true)
        assert.equal(items.find((i) => i.actionId === 'core:conversations.search')!.idempotent, true)
      }
    }

    const queried = await runActionTool(k, { discover: true, pluginId: 'core:', query: 'endpoints' }, 1)
    assert.deepEqual((JSON.parse(queried.text) as Array<{ actionId: string }>).map((i) => i.actionId), ['core:nodes.endpoints'])

    const descOk = await runActionTool(k, { describe: true, actionId: 'core:conversations.search' }, 1)
    assert.equal(descOk.isError, undefined)
    const manifest = JSON.parse(descOk.text) as ActionManifest
    assert.equal(manifest.pluginId, 'core:conversations')
    assert.equal(manifest.id, 'search')
    assert.deepEqual(manifest.cli?.command, ['search'])
    assert.ok((manifest.inputSchema.properties as Record<string, unknown>).maxPerConversation)
    assert.ok((manifest.inputSchema.properties as Record<string, unknown>).conversationIds)
    assert.doesNotThrow(() => validateOrThrow(manifest.outputSchema, { hits: [{ conversationId: 1, snippet: 'ok' }], hasMore: false }, 'invalid search page'))
    for (const invalid of [{}, { hits: [{ conversationId: '1', snippet: 'bad' }], hasMore: false }, { hits: [], hasMore: false, extra: 1 }]) {
      assert.throws(() => validateOrThrow(manifest.outputSchema, invalid, 'invalid search page'), HelmxError)
    }
    assert.equal((await runActionTool(k, { describe: true, actionId: 'core:skills.read' }, 1)).isError, undefined)

    // The history hint is tool guidance. The action catalog still excludes core:* manifests.
    let stripRunAction = false
    await k.plugins.register(makeTestPlugin('test:prompt-spy', (ctx) => {
      ctx.hook.onBeforeTurn((turn) => stripRunAction
        ? { action: 'transform', value: { ...turn, tools: turn.tools.filter((tool) => tool.name !== 'run_action') } }
        : undefined)
      ctx.action({
        id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
        handler: async () => ({ ok: true }),
      })
    }))
    const turns: ReturnType<typeof systemSectionsOf>[] = []
    for (const strip of [false, true]) {
      stripRunAction = strip
      k.__faux.setResponses([(ctx) => {
        turns.push(systemSectionsOf(ctx.messages))
        return fauxAssistantMessage('ok')
      }])
      await submitAndWait(k.conversations, 1, 'check prompt')
    }
    const promptActions = turns[0]!.find((s) => s.id === 'prompt.actions')
    assert.ok(promptActions && promptActions.text.includes('test:prompt-spy.ping') && !promptActions.text.includes('core:'))
    assert.ok(turns[0]!.some((s) => s.id === 'prompt.tools.run_action' && s.text.includes('core:conversations.grep')))
    assert.ok(!turns[1]!.some((s) => s.text.includes('core:conversations.grep')))
  })

  it('core:conversations lifecycle, FTS search/rewind->entry, list filters, and mutations', async (t) => {
    const k = await useCoreRuntime(t)
    const convA = (await postOk(k, 'conversations', 'create', { title: 'Searchable Alpha', tags: ['alpha'] })) as ConversationSummary
    const updated = await postOk(k, 'conversations', 'update', { conversationId: convA.id, title: 'Searchable Alpha Updated', pinned: true })
    assert.equal(updated.title, 'Searchable Alpha Updated')
    assert.equal(updated.pinned, true)

    k.__faux.setResponses([fauxAssistantMessage('quantumreply one'), fauxAssistantMessage('quantumreply two'), fauxAssistantMessage('quantumreply three')])
    for (const idx of [1, 2, 3]) {
      assert.match((await postOk(k, 'conversations', 'send', { conversationId: convA.id, text: `quantumtoken message ${idx}`, wait: true })).text, /quantumreply/)
    }

    for (const max of [1, 3]) {
      const body = (await expectApi(k, 'GET', `/api/search?q=quantumtoken&maxPerConversation=${max}`)) as { hits: Array<{ conversationId: number }> }
      assert.equal(body.hits.filter((h) => h.conversationId === convA.id).length, max)
    }
    for (const bad of ['0', '21', '-1', 'abc']) await apiErr(k, 'GET', `/api/search?q=quantumtoken&maxPerConversation=${bad}`, 400, 'validation_error')
    for (const badQ of [Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '), 'a'.repeat(1001)]) {
      await apiErr(k, 'GET', `/api/search?q=${encodeURIComponent(badQ)}`, 400, 'validation_error')
      await postErr(k, 'conversations', 'search', { q: badQ }, 400, 'validation_error')
    }

    const toolRes = await runActionTool(k, {
      actionId: 'core:conversations.search',
      input: { q: 'quantumtoken', conversationId: convA.id, maxPerConversation: 2, topLevelOnly: true },
    }, 1)
    assert.equal(toolRes.isError, undefined)
    const toolBody = JSON.parse(toolRes.text) as { hits: Array<{ conversationId: number; entryId?: number; profileId?: string; ownedBy?: string; updatedAt?: number }>; hasMore: boolean }
    assert.equal(toolBody.hits.filter((h) => h.conversationId === convA.id).length, 2)
    assert.equal(toolBody.hasMore, false)
    for (const hit of toolBody.hits) {
      assert.ok(typeof hit.entryId === 'number' && hit.entryId > 0 && typeof hit.profileId === 'string' && hit.ownedBy === 'human' && typeof hit.updatedAt === 'number')
    }

    const scope = { q: 'quantumtoken', conversationIds: [1, convA.id, convA.id], tag: 'alpha', limit: 1, offset: 1 }
    const scoped = await runActionTool(k, { actionId: 'core:conversations.search', input: scope }, 1)
    assert.equal(scoped.isError, undefined)
    assert.deepEqual(JSON.parse(scoped.text), { hits: toolBody.hits.slice(1), hasMore: false })
    const params = new URLSearchParams({ q: scope.q, conversationIds: JSON.stringify(scope.conversationIds), tag: 'alpha', limit: '1', offset: '1' })
    assert.deepEqual(await expectApi(k, 'GET', `/api/search?${params}`), JSON.parse(scoped.text))
    for (const conversationIds of [[], [1]]) {
      assert.deepEqual(await postOk(k, 'conversations', 'search', { q: scope.q, conversationIds }), { hits: [], hasMore: false })
    }
    for (const invalid of [{ conversationIds: [], conversationId: convA.id }, { conversationIds: ['1'] }, { conversationIds: [0] }, { conversationIds: Array(1001).fill(1) }, { conversationIds: [], extra: true }]) {
      await postErr(k, 'conversations', 'search', { q: scope.q, ...invalid }, 400, 'validation_error')
    }

    const sp1 = await postOk(k, 'conversations', 'search', { q: 'quantumtoken', conversationId: convA.id, maxPerConversation: 3, limit: 1, offset: 0 })
    const sp2 = await postOk(k, 'conversations', 'search', { q: 'quantumtoken', conversationId: convA.id, maxPerConversation: 3, limit: 2, offset: 1 })
    assert.equal(sp1.hits.length, 1); assert.equal(sp1.hasMore, true)
    assert.equal(sp2.hits.length, 2); assert.equal(sp2.hasMore, false)
    assert.notEqual(sp2.hits[0].entryId, sp1.hits[0].entryId)
    await postErr(k, 'conversations', 'search', { q: 'quantumtoken', maxPerConversation: 21 }, 400, 'validation_error')

    const p1 = await postOk(k, 'conversations', 'get', { conversationId: convA.id, limit: 2 })
    assert.equal(p1.entries.length, 2); assert.equal(typeof p1.nextCursor, 'string')
    assert.ok((await postOk(k, 'conversations', 'get', { conversationId: convA.id, limit: 2, cursor: p1.nextCursor })).entries.length >= 1)
    const firstEntryId = p1.entries[0].id
    assert.equal((await postOk(k, 'conversations', 'entry', { conversationId: convA.id, entryId: firstEntryId })).id, firstEntryId)
    await postErr(k, 'conversations', 'entry', { conversationId: convA.id, entryId: String(firstEntryId) }, 400, 'validation_error')
    const fullView = await expectApi(k, 'GET', `/api/conversations/${convA.id}?limit=2&view=full`)
    assert.deepEqual(fullView.entries.map((entry: { id: number }) => entry.id), p1.entries.map((entry: { id: number }) => entry.id))
    assert.ok(fullView.entries.some((entry: { model?: Array<{ provider?: string }> }) => entry.model?.[0]?.provider))
    assert.ok(p1.entries.every((entry: { model?: Array<{ provider?: string }> }) => entry.model?.[0]?.provider === undefined))

    await assertSearchResolvesEntry(k, convA.id, 'quantumtoken message 2', 'helmx.input', (e) => assert.equal((e.data as { text?: string })?.text, 'quantumtoken message 2'))
    await assertSearchResolvesEntry(k, convA.id, 'quantumreply two', 'pi.assistant', (e) => assert.match(JSON.stringify(e.model), /quantumreply two/))

    // List filters & pagination
    const childHelmx = await k.conversations.createConversation({ title: 'Child Helmx childtarget', parentConversationId: convA.id, ownedBy: 'helmx' })
    const grandchild = await k.conversations.createConversation({ title: 'Grandchild', parentConversationId: childHelmx.id, ownedBy: 'human' })
    const listPage = async (input: Record<string, unknown>) => (await postOk(k, 'conversations', 'list', input)) as { conversations: ConversationSummary[]; nextCursor?: string }
    const listIds = async (input: Record<string, unknown>) => (await listPage(input)).conversations.map((c) => c.id)
    const defIds = await listIds({})
    assert.ok(defIds.includes(convA.id) && defIds.includes(childHelmx.id))
    assert.ok(!(await listIds({ level: 'top' })).includes(childHelmx.id))
    assert.ok((await listIds({ level: 'all', ownedBy: 'human' })).includes(grandchild.id))
    assert.ok(!(await listIds({ level: 'all', ownedBy: 'human' })).includes(childHelmx.id))
    assert.deepEqual(await listIds({ parentConversationId: convA.id, ownedBy: 'helmx' }), [childHelmx.id])
    assert.deepEqual(await listIds({ parentConversationId: convA.id, level: 'top' }), [])
    assert.deepEqual(await listIds({ parentConversationId: convA.id, ownedBy: 'human' }), [])
    await postErr(k, 'conversations', 'list', { all: true }, 400, 'validation_error')
    await postErr(k, 'conversations', 'list', { status: 'paused' }, 400, 'validation_error')
    await apiErr(k, 'GET', '/api/conversations?topLevelOnly=true', 400, 'validation_error')
    assert.deepEqual(await listIds({ q: 'childtarget' }), [childHelmx.id])
    assert.ok((await listIds({ nodeId: 'local' })).includes(convA.id))
    assert.ok((await listIds({ cwd: convA.cwd })).includes(convA.id))
    const lp1 = await listPage({ limit: 1 })
    assert.ok(lp1.nextCursor)
    assert.deepEqual(lp1.conversations.map((c) => c.id), defIds.slice(0, 1))
    const lp2 = await listPage({ limit: 1, cursor: lp1.nextCursor })
    assert.deepEqual(lp2.conversations.map((c) => c.id), defIds.slice(1, 2))
    assert.deepEqual(await expectApi(k, 'GET', `/api/conversations?limit=1&cursor=${lp1.nextCursor}`), lp2)
    await postErr(k, 'conversations', 'list', { sort: 'id', cursor: lp1.nextCursor }, 400, 'validation_error')

    const archiveTag = 'helmx:archived'
    const older = await k.conversations.createConversation({ title: 'Older archive', ownedBy: 'human', tags: [archiveTag] })
    const newer = await k.conversations.createConversation({ title: 'Newer archive', ownedBy: 'human', tags: [archiveTag] })
    await k.conversations.updateConversation(older.id, { title: 'Recently renamed archive' })
    const archived = { tag: archiveTag, level: 'top', ownedBy: 'human', sort: 'createdAt', limit: 1 }
    const candidates = [older.id, newer.id, older.id, childHelmx.id, convA.id]
    const firstArchive = await listPage({ ...archived, conversationIds: candidates })
    assert.deepEqual(firstArchive.conversations.map(c => c.id), [newer.id])
    assert.ok(firstArchive.nextCursor)
    const nextArchive = await expectApi(k, 'GET', `/api/conversations?tag=helmx%3Aarchived&level=top&ownedBy=human&sort=createdAt&limit=1&conversationIds=${encodeURIComponent(JSON.stringify(candidates))}&cursor=${firstArchive.nextCursor}`)
    assert.deepEqual(nextArchive.conversations.map((c: ConversationSummary) => c.id), [older.id])
    assert.equal(nextArchive.nextCursor, undefined)
    assert.deepEqual(await listIds({ ...archived, conversationIds: [] }), [])
    await postErr(k, 'conversations', 'list', { ...archived, cursor: firstArchive.nextCursor }, 400, 'validation_error')
    await postErr(k, 'conversations', 'list', { conversationIds: [0] }, 400, 'validation_error')
    await postErr(k, 'conversations', 'list', { conversationIds: Array(501).fill(older.id) }, 400, 'validation_error')

    // Fork / reset / abort / compact / withdraw / delete
    const forked = await postOk(k, 'conversations', 'fork', { conversationId: convA.id, title: 'Forked Alpha' })
    assert.equal(forked.title, 'Forked Alpha'); assert.equal(forked.parentConversationId, undefined)
    assert.equal((await postOk(k, 'conversations', 'reset', { conversationId: forked.id, handoff: 'fresh start' })).id, forked.id)
    assert.deepEqual(await postOk(k, 'conversations', 'abort', { conversationId: forked.id }), { ok: true })
    assert.equal(typeof (await postOk(k, 'conversations', 'compact', { conversationId: convA.id, instructions: 'keep key facts' })).taskId, 'number')
    await postErr(k, 'conversations', 'withdraw', { conversationId: forked.id, submissionId: 999999 }, 404, 'not_found')
    assert.deepEqual(await postOk(k, 'conversations', 'delete', { conversationId: forked.id }), { ok: true })

    // Queued inbox + rewind resend search -> entry parity
    const rwConv = await k.conversations.createConversation({ title: 'Search Entry E2E' })
    k.__faux.setResponses([
      fauxAssistantMessage('initial reply needle_alpha'),
      fauxAssistantMessage('queued reply needle_beta'),
      fauxAssistantMessage('rewritten reply needle_gamma'),
    ])
    await k.conversations.submitInput(rwConv.id, 'initial user needle_one')
    await submitAndWait(k.conversations, rwConv.id, 'queued user needle_two', { whenBusy: 'followUp' })
    const queuedId = await assertSearchResolvesEntry(k, rwConv.id, 'needle_two', 'helmx.input', (e) => assert.equal((e.data as { text?: string }).text, 'queued user needle_two'))
    await assertSearchResolvesEntry(k, rwConv.id, 'needle_beta', 'pi.assistant', (e) => assert.match(JSON.stringify(e.model), /needle_beta/))

    await submitAndWait(k.conversations, rwConv.id, 'rewritten user needle_three', { replaceFromEntryId: queuedId })
    for (const stale of ['needle_two', 'needle_beta']) {
      assert.equal(((await postOk(k, 'conversations', 'search', { q: stale })) as { hits: unknown[] }).hits.length, 0)
    }
    const rewrittenId = await assertSearchResolvesEntry(k, rwConv.id, 'needle_three', 'helmx.input', (e) => assert.equal((e.data as { text?: string }).text, 'rewritten user needle_three'))
    assert.ok(rewrittenId > queuedId)
  })

  it('enforces parity, self-mutation guard (409), honest origin, and ownership inheritance on create/fork', async (t) => {
    const k = await useCoreRuntime(t)
    const humanTarget = await k.conversations.createConversation({ title: 'Human Owned Target', ownedBy: 'human' })
    const helmxCaller = await k.conversations.createConversation({ title: 'Helmx Caller', ownedBy: 'helmx' })
    const helmxTarget = await k.conversations.createConversation({ title: 'Helmx Target', ownedBy: 'helmx' })
    const helmxParent = await k.conversations.createConversation({ title: 'Helmx Parent', ownedBy: 'helmx' })
    await k.conversations.createConversation({ title: 'Human Child', parentConversationId: helmxParent.id, ownedBy: 'human' })

    // 1. Full agent-human parity
    await postOk(k, 'conversations', 'get', { conversationId: humanTarget.id }, helmxCaller.id)
    assert.equal((await postOk(k, 'conversations', 'update', { conversationId: humanTarget.id, title: 'Updated By Helmx' }, helmxCaller.id)).title, 'Updated By Helmx')
    k.__faux.setResponses([fauxAssistantMessage('human target reply')])
    await postOk(k, 'conversations', 'send', { conversationId: humanTarget.id, text: 'hello from helmx agent', wait: true }, helmxCaller.id)
    const lastInput = (await k.conversations.getConversationDetail(humanTarget.id, { limit: 20 })).entries.find((e) => e.kind === 'helmx.input')
    assert.equal((lastInput?.data as { origin?: string })?.origin, 'agent')
    await postOk(k, 'conversations', 'abort', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(k, 'conversations', 'reset', { conversationId: humanTarget.id, handoff: 'reset' }, helmxCaller.id)
    await postOk(k, 'conversations', 'compact', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(k, 'conversations', 'delete', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(k, 'conversations', 'delete', { conversationId: helmxParent.id }, helmxCaller.id)
    assert.equal((await postOk(k, 'conversations', 'update', { conversationId: helmxTarget.id, title: 'Helmx Updated' }, helmxCaller.id)).title, 'Helmx Updated')

    // 2. Self-mutation guard
    for (const callerId of [1, helmxCaller.id]) {
      for (const action of ['continue', 'abort', 'reset', 'delete'] as const) {
        await postErr(k, 'conversations', action, { conversationId: callerId }, 409, 'self_mutation_forbidden', callerId)
      }
    }

    await postErr(k, 'conversations', 'send', { conversationId: helmxCaller.id, text: 'self wait', wait: true }, 409, 'self_wait_forbidden', helmxCaller.id)

    const withRequestId = { text: 'invalid key', requestId: ' ' }
    await postErr(k, 'conversations', 'send', { conversationId: helmxTarget.id, ...withRequestId }, 400, 'validation_error')
    await apiErr(k, 'POST', `/api/conversations/${helmxTarget.id}/input`, 400, 'validation_error', withRequestId)

    // 3. Honest origin: session context forces 'agent', direct HTTP uses 'human'
    const observedOrigins: string[] = []
    await k.plugins.register({ id: 'test:origin-spy', definePlugin: (ctx) => { ctx.hook.onInput((p) => { observedOrigins.push(p.input.origin) }) } })
    k.__faux.setResponses([fauxAssistantMessage('ack 1'), fauxAssistantMessage('ack 2'), fauxAssistantMessage('ack 3')])
    const keyed = { conversationId: helmxTarget.id, text: 'from session', requestId: 'client-supplied', wait: true }
    const reply = await postOk(k, 'conversations', 'send', keyed, 1)
    assert.deepEqual(await postOk(k, 'conversations', 'send', keyed, 1), reply)
    await postErr(k, 'conversations', 'send', keyed, 409, 'request_id_conflict')
    assert.equal((await runActionTool(k, { actionId: 'core:conversations.send', input: { conversationId: helmxTarget.id, text: 'from run_action', wait: true } }, helmxCaller.id)).isError, undefined)
    await postOk(k, 'conversations', 'send', { conversationId: helmxTarget.id, text: 'from direct http', wait: true })
    assert.deepEqual(observedOrigins, ['agent', 'agent', 'human'])

    // 4. Create defaults + fork ownership inheritance & forkedFrom lineage
    const humanSource = await k.conversations.createConversation({ title: 'Human Source', ownedBy: 'human' })
    const helmxSource = await k.conversations.createConversation({ title: 'Helmx Source', ownedBy: 'helmx' })
    k.__faux.setResponses([fauxAssistantMessage('human hist'), fauxAssistantMessage('helmx hist')])
    for (const [id, msg] of [[humanSource.id, 'seed human'], [helmxSource.id, 'seed helmx']] as const) {
      await submitAndWait(k.conversations, id, msg)
    }
    for (const [input, cid, owner] of [
      [{ title: 'Default' }, helmxCaller.id, 'human'],
      [{ title: 'Explicit Human', ownedBy: 'human' }, helmxCaller.id, 'human'],
      [{ title: 'Explicit Helmx', ownedBy: 'helmx' }, helmxCaller.id, 'helmx'],
      [{ title: 'Child Under Helmx', parentConversationId: helmxSource.id }, undefined, 'helmx'],
      [{ title: 'Human Under Helmx', parentConversationId: helmxSource.id, ownedBy: 'human' }, undefined, 'human'],
    ] as const) {
      const c = await postOk(k, 'conversations', 'create', input, cid)
      assert.equal(c.ownedBy, owner); assert.equal(k.ownership.getOwnership(c.id), owner)
    }
    for (const [input, cid, owner, fromId] of [
      [{ conversationId: humanSource.id, title: 'Fork Human' }, helmxCaller.id, 'human', humanSource.id],
      [{ conversationId: helmxSource.id, title: 'Fork Helmx' }, helmxCaller.id, 'helmx', helmxSource.id],
      [{ conversationId: helmxSource.id, title: 'Promoted Fork', ownedBy: 'human' }, helmxCaller.id, 'human', helmxSource.id],
      [{ conversationId: humanSource.id, title: 'Explicit Helmx Fork', ownedBy: 'helmx' }, undefined, 'helmx', humanSource.id],
    ] as const) {
      const f = await postOk(k, 'conversations', 'fork', input, cid)
      assert.equal(f.ownedBy, owner); assert.equal(f.parentConversationId, undefined)
      assert.equal(f.forkedFrom?.conversationId, fromId); assert.equal(k.ownership.getOwnership(f.id), owner)
    }
  })

  it('Profile pointers persist independently of execution defaults and are read under the caller scope', async t => {
    const k = await useCoreRuntime(t)
    const id = 'resource-owner'
    const cwd = join(k.dataDir, 'work')
    mkdirSync(cwd)
    const path = join(cwd, 'manual.md')
    const secret = 'private-material-credential'
    k.stash.addRedaction(secret)
    writeFileSync(path, `first line\n${secret}\nmanual body`)
    const outside = join(k.dataDir, 'outside.md')
    writeFileSync(outside, 'external material')
    const resources = [
      { id: 'manual', kind: 'file', nodeId: 'local', path, name: 'Manual' },
      { id: 'outside', kind: 'file', nodeId: 'local', path: outside, name: 'Outside' },
      { id: 'disconnected', kind: 'file', nodeId: 'offline', path, name: 'Other <repo>' },
      { id: 'note', kind: 'reference', name: 'Note', reference: { provider: 'absent', kind: 'document', id: 'doc', label: 'Doc' } },
    ]
    const url = `/api/profiles/${id}`
    const invalid = [{ cwd }, { nodeId: 'local' }, { resources: [{ id: 'repo', kind: 'workspace', nodeId: 'local', cwd, name: 'Repo' }] }]
    for (const fields of invalid) {
      await apiErr(k, 'POST', '/api/profiles', 400, 'validation_error', { id, ...fields })
      await postErr(k, 'profiles', 'create', { id, ...fields }, 400, 'validation_error')
    }
    await expectApi(k, 'POST', '/api/profiles', { id, resources }, 201)
    for (const fields of invalid) {
      await apiErr(k, 'PUT', url, 400, 'validation_error', fields)
      await postErr(k, 'profiles', 'update', { id, ...fields }, 400, 'validation_error')
    }
    assert.deepEqual((await postOk(k, 'profiles', 'update', { id, name: 'Reviewer' })).resources, resources)
    assert.deepEqual((await expectApi(k, 'GET', url)).resources, resources)
    const owner = await k.conversations.createConversation({ profileId: id, cwd })
    assert.deepEqual([owner.nodeId, owner.cwd], ['local', cwd])
    const explicit = await k.conversations.createConversation({ profileId: id, nodeId: 'local', cwd: k.dataDir })
    assert.equal(explicit.cwd, k.dataDir)
    await postOk(k, 'profiles', 'create', { id: 'limited', restrictToCwd: true })
    const limited = await k.conversations.createConversation({ profileId: 'limited', cwd })
    const manual = { id, resourceId: 'manual' }
    const first = await runActionTool(k, { actionId: 'core:profiles.read_resource', input: { ...manual, limit: 1 } }, limited.id)
    assert.deepEqual(JSON.parse(first.text), { content: 'first line', totalLines: 3, truncated: true, nextOffset: 2 })
    const rest = await expectApi(k, 'GET', `${url}/resources/manual?offset=2&conversationId=${limited.id}`)
    assert.equal(rest.truncated, false)
    assert.ok(!rest.content.includes(secret) && rest.content.endsWith('manual body'))
    await apiErr(k, 'GET', `${url}/resources/disconnected`, 409, 'node_offline')
    await apiErr(k, 'GET', `${url}/resources/note?conversationId=${owner.id}`, 409, 'reference_provider_unavailable')
    await apiErr(k, 'GET', `${url}/resources/manual?path=x`, 400, 'validation_error')
    await apiErr(k, 'GET', `${url}/resources/manual?limit=501`, 400, 'validation_error')
    await apiErr(k, 'GET', `${url}/resources/outside?conversationId=${limited.id}`, 403, 'path_outside_workspace')
    for (const resourceId of ['outside', 'disconnected']) {
      await postErr(k, 'profiles', 'read_resource', { id, resourceId, conversationId: owner.id }, 403, 'path_outside_workspace', limited.id)
    }
    await assert.rejects(handleApi(new Request(`http://hub${url}/resources/outside?conversationId=${owner.id}`), k, undefined, {
      authKind: 'process', processScope: { nodeId: 'local', conversationId: limited.id },
    }), { code: 'path_outside_workspace' })
    const prompt = async () => {
      let text = ''
      k.__faux.setResponses([ctx => {
        text = systemSectionsOf(ctx.messages).map(section => section.text).join('\n')
        return fauxAssistantMessage('ok')
      }])
      await submitAndWait(k.conversations, owner.id, 'show available resources')
      return text
    }
    const offered = await prompt()
    assert.match(offered, /<profile_resources id="resource-owner">/)
    assert.match(offered, /Other &lt;repo&gt; \(offline\)/)
    assert.match(offered, /core:profiles\.read_resource/)
    assert.doesNotMatch(offered, /manual body|manual\.md|external material/)
    await apiErr(k, 'PUT', url, 400, 'validation_error', { resources: [resources[0], resources[0]] })
    await postErr(k, 'profiles', 'update', { id, resources: [{ ...resources[0], path: 'relative' }] }, 400, 'validation_error')
    assert.deepEqual((await postOk(k, 'profiles', 'update', { id, resources: [] })).resources, [])
    await apiErr(k, 'GET', `${url}/resources/manual`, 404, 'not_found')
    assert.doesNotMatch(await prompt(), /profile_resources|core:profiles\.read_resource/)
    assert.deepEqual((await expectApi(k, 'PUT', url, { resources })).resources, resources)
    const switched = await k.conversations.updateConversation(owner.id, { profileId: 'limited' })
    assert.deepEqual([switched.nodeId, switched.cwd], ['local', cwd])
    await postErr(k, 'profiles', 'read_resource', { id, resourceId: 'outside' }, 403, 'path_outside_workspace', owner.id)
  })

  it('core:providers replaces the HTTP catalog, reloads models and keeps credentials out of tool results', async (t) => {
    const k = await openTestRuntime(t, { useFaux: false })
    const gateway = { id: 'gw-demo', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }
    const secret = 'registered-gateway-key'
    await k.credentials.set(gateway.id, secret)
    const result = await runActionTool(k, { actionId: 'core:providers.set', input: { providers: [gateway] } }, 1)
    assert.equal(result.isError, undefined, result.text)
    assert.deepEqual(JSON.parse(result.text), [gateway])
    assert.ok(k.models.listModelProviders().some(p => p.id === gateway.id))
    assert.equal(k.models.apiKeyCache[gateway.id], secret)
    assert.deepEqual(await expectApi(k, 'GET', '/api/providers'), [gateway])
    await postErr(k, 'providers', 'set', { providers: [{ ...gateway, apiKey: 'invalid-field' }] }, 400, 'validation_error')
    await postErr(k, 'providers', 'list', { extra: true }, 400, 'validation_error')
    assert.deepEqual(await postOk(k, 'providers', 'list', {}), [gateway])
    k.stash.addRedaction('gw.example')
    const list = await runActionTool(k, { actionId: 'core:providers.list' }, 1)
    assert.equal(list.isError, undefined, list.text)
    assert.equal(list.text.includes(secret), false)
    assert.equal(JSON.parse(list.text)[0].baseUrl, k.stash.redact(gateway.baseUrl))
    await expectApi(k, 'PUT', '/api/providers', { providers: [] })
    assert.deepEqual(await postOk(k, 'providers', 'list', {}), [])
    assert.ok(!k.models.listModelProviders().some(p => p.id === gateway.id))
  })

  it('core:profiles, models, nodes, plugins, asks, and skills E2E + secret/managed enforcement', async (t) => {
    const k = await useCoreRuntime(t)
    const dir = k.dataDir

    // Profiles
    const created = await postOk(k, 'profiles', 'create', { id: 'reviewer', name: 'Reviewer', restrictToCwd: true, system: 'Review carefully.' })
    assert.equal(created.id, 'reviewer'); assert.equal(created.restrictToCwd, true); assert.equal(created.system, 'Review carefully.')
    await postErr(k, 'profiles', 'create', { id: 'spoofed', managedByPlugin: 'builtin:mentions' }, 403, 'profile_managed_by_plugin')
    const upd = await postOk(k, 'profiles', 'update', { id: 'reviewer', name: 'Senior Reviewer' })
    assert.equal(upd.name, 'Senior Reviewer'); assert.equal(upd.restrictToCwd, true); assert.equal(upd.system, 'Review carefully.')
    await k.profiles.save({ id: 'managed-role', name: 'Managed', managedByPlugin: 'builtin:demo' })
    assert.equal((await postOk(k, 'profiles', 'update', { id: 'managed-role', name: 'Managed Renamed' })).managedByPlugin, 'builtin:demo')
    await postErr(k, 'profiles', 'update', { id: 'managed-role', managedByPlugin: 'other:plugin' }, 403, 'profile_managed_by_plugin')
    await postErr(k, 'profiles', 'delete', { id: 'managed-role' }, 403, 'profile_managed_by_plugin')
    assert.ok(((await postOk(k, 'profiles', 'list', {})) as Array<{ id: string }>).some((p) => p.id === 'reviewer'))
    assert.equal((await postOk(k, 'profiles', 'get', { id: 'reviewer' })).name, 'Senior Reviewer')
    assert.deepEqual(await postOk(k, 'profiles', 'delete', { id: 'reviewer' }), { ok: true })

    // Models
    const secretKey = 'sk-super-secret-provider-key-9999'
    await k.credentials.set('openai', secretKey); k.stash.addRedaction(secretKey)
    assert.ok(Array.isArray((await postOk(k, 'models', 'list', {})).models))
    const filtered = (await postOk(k, 'models', 'list', { q: 'faux' })).models as Array<{ provider: string; modelId: string }>
    assert.ok(filtered.length >= 1 && filtered.every((m) => `${m.provider}/${m.modelId}`.toLowerCase().includes('faux')))
    const none = await postOk(k, 'models', 'list', { q: 'nonexistent-model-xyz' })
    assert.deepEqual(none.models, []); assert.deepEqual(none.thinkingLevels, {})
    const providers = await postOk(k, 'models', 'providers', {})
    assert.ok(Array.isArray(providers) && !JSON.stringify(providers).includes(secretKey))
    const setDef = await postOk(k, 'models', 'default', { model: 'faux/faux-1', thinkingLevel: 'low' })
    assert.equal(setDef.ok, true); assert.equal(setDef.defaultModel, 'faux/faux-1'); assert.equal(setDef.defaultThinkingLevel, 'low')
    assert.equal((await postOk(k, 'models', 'filter', { provider: 'faux', disabledModels: ['faux-2'] })).ok, true)
    await postOk(k, 'models', 'filter', { provider: 'faux', disabledModels: [] })
    await postErr(k, 'models', 'refresh', { force: true }, 400, 'runtime_provider_unsupported')

    // Nodes
    const subConv = await k.conversations.createConversation({ title: 'subagent', parentConversationId: 1, ownedBy: 'human' })
    const helmxConv = await k.conversations.createConversation({ title: 'bg-helmx', ownedBy: 'helmx' })
    assert.ok(((await postOk(k, 'nodes', 'list', {})) as Array<{ id: string }>).some((n) => n.id === 'local'))
    assert.deepEqual(await postOk(k, 'nodes', 'forwards', {}), [])
    await postErr(k, 'nodes', 'forward_inspect', { id: 'fwd-11111111-2222-3333-4444-555555555555' }, 404)
    await postErr(k, 'nodes', 'upgrade_check', {}, 400, 'cannot_upgrade_local', 1)
    for (const cid of [subConv.id, helmxConv.id]) {
      for (const [act, payload] of [['remove', { id: 'node-1' }], ['upgrade', { id: 'node-1' }], ['forward_stop', { id: 'fwd-11111111-2222-3333-4444-555555555555' }]] as const) {
        const res = await apiCall(k, 'POST', actionPath('nodes', act), { input: payload, conversationId: cid })
        assert.notEqual(res.status, 403); assert.notEqual(res.code, 'conversation_scope_violation')
      }
    }

    // Plugins + secret masking + scope
    const secretCfg = 'plugin-secret-token-xyz-789'
    await k.plugins.register({
      id: 'test:secret-cfg', name: 'Secret Config Test',
      definePlugin: (ctx) => {
        ctx.configSchema({ type: 'object', additionalProperties: false, properties: { apiToken: { type: 'string', 'x-helmx': { secret: true } }, mode: { type: 'string', default: 'standard' } } })
        ctx.doc('status', { ready: true }, { public: true })
      },
    })
    await k.plugins.setConfig('test:secret-cfg', { apiToken: secretCfg, mode: 'fast' })
    const cfgGet = await postOk(k, 'plugins', 'config_get', { id: 'test:secret-cfg' }, 1)
    assert.equal(cfgGet.values.apiToken, '******'); assert.equal(cfgGet.values.mode, 'fast')
    assert.equal(JSON.stringify(cfgGet).includes(secretCfg), false)
    assert.deepEqual((await postOk(k, 'plugins', 'doc', { pluginId: 'test:secret-cfg', name: 'status' }, 1)).value, { ready: true })
    assert.equal((await postOk(k, 'plugins', 'manifest', { id: 'test:secret-cfg' }, 1)).id, 'test:secret-cfg')
    const allM = (await postOk(k, 'plugins', 'manifest', {}, 1)) as Array<{ id: string }>
    assert.ok(Array.isArray(allM) && !allM.some((m) => m.id.startsWith('core:')))
    const pList = (await postOk(k, 'plugins', 'list', {}, 1)) as Array<{ id: string }>
    assert.ok(pList.some((p) => p.id === 'test:secret-cfg') && !pList.some((p) => p.id.startsWith('core:')))
    await postErr(k, 'plugins', 'doctor', { target: './relative-dir' }, 400, 'validation_error', 1)
    for (const cid of [subConv.id, helmxConv.id, 1]) {
      await postOk(k, 'plugins', 'config_set', { id: 'test:secret-cfg', values: { mode: `turbo-${cid}` } }, cid)
      assert.equal(k.plugins.getConfig('test:secret-cfg').mode, `turbo-${cid}`)
    }
    await postOk(k, 'plugins', 'disable', { id: 'test:secret-cfg' }, helmxConv.id)
    assert.equal(k.plugins.get('test:secret-cfg')?.enabled, false)
    await postOk(k, 'plugins', 'enable', { id: 'test:secret-cfg' }, subConv.id)
    assert.equal(k.plugins.get('test:secret-cfg')?.enabled, true)
    assert.ok(Array.isArray((await postOk(k, 'plugins', 'rescan', {}, helmxConv.id)).registered))

    // Asks: list, self-approval 409, CAS expectedStateSeq, cancel, __proto__ defense
    const ask1 = k.asks.createAsk({ id: 'ask-answer-test', conversationId: 1, title: 'Approve?', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'Confirm' } }, required: ['ok'] } })
    const ask2 = k.asks.createAsk({ id: 'ask-cancel-test', conversationId: 1, title: 'Cancel?', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', title: 'Note' } } } })
    await waitFor(() => k.asks.listAsks('pending').length >= 2)
    assert.equal((await postOk(k, 'asks', 'list', { conversationId: 1, status: 'pending' }, 1)).length, 2)
    assert.deepEqual(((await expectApi(k, 'GET', '/api/asks?conversationId=1&status=pending')) as Array<{ id: string }>).map((a) => a.id), ['ask-answer-test', 'ask-cancel-test'])
    assert.deepEqual(await expectApi(k, 'GET', `/api/asks?conversationId=${subConv.id}&status=pending`), [])

    const agentToken = k.processTokenForScope({ nodeId: 'local', conversationId: 1 })
    const self = await createHubHandler(k)(new Request(`http://hub${actionPath('asks', 'answer')}`, {
      method: 'POST', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: { id: 'ask-answer-test', answers: { ok: 'yes' } } }),
    }))
    assert.equal(self.status, 409)
    assert.equal((await self.json() as { error: { code: string } }).error.code, 'self_mutation_forbidden')
    const selfTool = await runActionTool(k, { actionId: 'core:asks.answer', input: { id: 'ask-answer-test', answers: { ok: 'yes' } } }, 1)
    assert.equal(selfTool.isError, true); assert.match(selfTool.text, /cannot invoke core:asks\.answer on itself/i)

    await postErr(k, 'asks', 'answer', { id: 'ask-answer-test', answers: { ok: true }, expectedStateSeq: 999_999 }, 409, 'ask_state_conflict', helmxConv.id)
    await postOk(k, 'asks', 'answer', { id: 'ask-answer-test', answers: { ok: true }, expectedStateSeq: k.conversations.getConversation(1).stateChangeSeq }, helmxConv.id)
    const ask1Res = await ask1
    assert.equal(ask1Res.status, 'answered'); assert.equal(ask1Res.answers.ok, true)
    await postOk(k, 'asks', 'cancel', { id: 'ask-cancel-test' }, helmxConv.id)
    assert.equal((await ask2).status, 'cancelled')
    assert.deepEqual(((await expectApi(k, 'GET', '/api/asks?conversationId=1&status=answered')) as Array<{ id: string }>).map((a) => a.id), ['ask-answer-test'])
    assert.deepEqual(((await expectApi(k, 'GET', '/api/asks?status=cancelled')) as Array<{ id: string }>).map((a) => a.id), ['ask-cancel-test'])

    const protoAsk = k.asks.createAsk({ id: 'ask-proto-key', conversationId: 1, title: 'Proto?', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } } })
    await waitFor(() => k.asks.listAsks('pending').some((a) => a.id === 'ask-proto-key'))
    const protoAnswers = JSON.parse('{"ok":"true","__proto__":"polluted"}') as Record<string, string>
    assert.ok(Object.hasOwn(protoAnswers, '__proto__'))
    await assert.rejects(
      () => k.plugins.invokeAction('core:asks', 'answer', { id: 'ask-proto-key', answers: protoAnswers }),
      isHelmxError('validation_error', undefined, /forbidden prototype key/),
    )
    await apiErr(k, 'POST', '/api/asks/ask-proto-key/answer', 400, 'validation_error', { answers: protoAnswers })
    await expectApi(k, 'POST', '/api/asks/ask-proto-key/answer', { answers: { ok: true } })
    assert.deepEqual((await protoAsk).answers, { ok: true })

    const seq = k.conversations.getConversation(1).stateChangeSeq
    const staleAsks = ['stale-http', 'stale-action'].map((id) => k.asks.createAsk({
      id, conversationId: 1, kind: 'approval', title: 'Confirm', expectedStateSeq: seq,
      inputSchema: { type: 'object' },
    }))
    await waitFor(() => k.conversations.getConversation(1).pendingAskCount === 2)
    await k.conversations.updateConversation(1, { title: 'CAS state advanced' })
    await apiErr(k, 'POST', '/api/asks/stale-http/answer', 409, 'ask_state_conflict', { answers: {}, expectedStateSeq: seq })
    await postErr(k, 'asks', 'answer', { id: 'stale-action', answers: {}, expectedStateSeq: seq }, 409, 'ask_state_conflict', helmxConv.id)
    assert.deepEqual(await Promise.all(staleAsks), [
      { id: 'stale-http', status: 'superseded', answers: {} },
      { id: 'stale-action', status: 'superseded', answers: {} },
    ])

    // Skills read/list/catalog + save/delete across sessions/tokens + managed protections
    const skillDir = join(dir, 'skills', 'demo-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\nHello skill.')
    for (const cid of [1, helmxConv.id, undefined]) {
      assert.ok(((await postOk(k, 'skills', 'list', {}, cid)) as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))
      const cat = await postOk(k, 'skills', 'catalog', { nodeId: 'local' }, cid)
      assert.equal(cat.nodeId, 'local')
      assert.ok((cat.skills as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))
      assert.match((await postOk(k, 'skills', 'read', { id: 'demo-skill', ...(cid === undefined ? { nodeId: 'local' } : {}) }, cid)).text, /Hello skill/)
    }
    assert.deepEqual(((await postOk(k, 'skills', 'list', { q: 'demo skill' })) as Array<{ id: string }>).map((s) => s.id), ['demo-skill'])
    assert.deepEqual(((await postOk(k, 'skills', 'catalog', { nodeId: 'local', q: 'demo-skill' })).skills as Array<{ id: string }>).map((s) => s.id), ['demo-skill'])
    await postErr(k, 'skills', 'catalog', { nodeId: '  ' }, 400, 'validation_error')
    await postErr(k, 'skills', 'read', { id: 'demo-skill', cwd: '/x' }, 400, 'validation_error')
    await postErr(k, 'skills', 'read', { id: 'demo-skill', path: '../escape.txt' }, 400, 'path_traversal')

    const skillPayload = { id: 'ops-playbook', skillMd: '---\nname: Ops Playbook\ndescription: Custom\n---\n\n# Ops\n', references: { 'references/check.md': '# Check\n' } }
    for (const cid of [subConv.id, helmxConv.id]) {
      await postOk(k, 'skills', 'save', skillPayload, cid)
      await postOk(k, 'skills', 'delete', { id: 'ops-playbook' }, cid)
    }
    const viaTool = await runActionTool(k, { actionId: 'core:skills.save', input: skillPayload }, 1)
    assert.equal(viaTool.isError, undefined, viaTool.text)
    const saved = JSON.parse(viaTool.text) as { id: string; name: string; references: string[] }
    assert.equal(saved.id, 'ops-playbook'); assert.equal(saved.name, 'Ops Playbook'); assert.deepEqual(saved.references, ['references/check.md'])

    await apiErr(k, 'PUT', '/api/skills/spoofed', 403, 'managed_skill_readonly', { skillMd: '---\nname: spoofed\nmanagedByPlugin: core:host\n---\nhi\n' })
    await apiErr(k, 'PUT', '/api/skills/helmx-cli', 403, 'managed_skill_readonly', { skillMd: '---\nname: helmx-cli\n---\ntamper\n' })
    await apiErr(k, 'DELETE', '/api/skills/helmx-cli', 403, 'managed_skill_readonly')
    for (const scope of [
      { nodeId: 'local', conversationId: subConv.id }, { nodeId: 'local', conversationId: helmxConv.id },
      { nodeId: 'remote-1', conversationId: 1 }, { nodeId: 'local', conversationId: 1 },
    ]) {
      const r = await handleApi(new Request('http://hub/api/skills/ops-playbook', {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ skillMd: `---\nname: Ops ${scope.nodeId}-${scope.conversationId}\ndescription: v2\n---\n# v2\n` }),
      }), k as never, undefined, { authKind: 'process', processScope: scope })
      assert.equal(r.status, 200)
    }
    assert.deepEqual(await postOk(k, 'skills', 'delete', { id: 'ops-playbook' }, 1), { ok: true })
    await apiErr(k, 'DELETE', '/api/skills/ops-playbook', 404, 'not_found')
  })

  it('enforces expectedStateSeq CAS, closes TOCTOU races across all mutations, and supports absent guards', async (t) => {
    const k = await useCoreRuntime(t)
    const helmxCaller = await k.conversations.createConversation({ title: 'Helmx Caller', ownedBy: 'helmx' })
    const casTarget = await k.conversations.createConversation({ title: 'CAS Target', ownedBy: 'human' })

    // 1. Stale expectedStateSeq rejects across all 8 mutations + double-fault ordering + exact CAS succeeds
    const seqNow = k.conversations.getConversation(casTarget.id).stateChangeSeq
    const stale = { conversationId: casTarget.id, expectedStateSeq: seqNow + 50 }
    for (const [act, payload] of Object.entries({
      update: { title: 'stale' },
      runtime_model: { model: 'faux/faux-1' },
      send: { text: 'stale' },
      continue: {}, abort: {}, reset: {}, compact: {}, delete: {},
    })) {
      await postErr(k, 'conversations', act, { ...stale, ...payload }, 409, 'state_seq_conflict', helmxCaller.id)
    }

    await postErr(k, 'conversations', 'send', { conversationId: casTarget.id, text: 'x', modelScope: 'nextTurn', expectedStateSeq: seqNow + 99 }, 400, 'validation_error', helmxCaller.id)
    await apiErr(k, 'POST', `/api/conversations/${casTarget.id}/input`, 400, 'validation_error', { text: 'x', modelScope: 'nextTurn', expectedStateSeq: seqNow + 99 })

    k.__faux.setResponses([fauxAssistantMessage('cas accepted')])
    assert.match((await postOk(k, 'conversations', 'send', { conversationId: casTarget.id, text: 'fresh cas', expectedStateSeq: seqNow, wait: true }, helmxCaller.id)).text, /cas accepted/)
    const nextSeq = k.conversations.getConversation(casTarget.id).stateChangeSeq
    assert.ok(nextSeq > seqNow)
    assert.deepEqual(await postOk(k, 'conversations', 'abort', { conversationId: casTarget.id, expectedStateSeq: nextSeq }, helmxCaller.id), { ok: true })
    await postErr(k, 'conversations', 'abort', { conversationId: casTarget.id, expectedStateSeq: seqNow }, 409, 'state_seq_conflict')

    // 2. Deterministic onInput-hook TOCTOU race on send
    const sendRaceTarget = await k.conversations.createConversation({ title: 'Send Race', ownedBy: 'human' })
    const sendHook = await pauseInput(t, k, 'test:send-race-barrier', (p) => p.conversationId === sendRaceTarget.id)
    const sendSeq = k.conversations.getConversation(sendRaceTarget.id).stateChangeSeq
    const sendRace = postErr(k, 'conversations', 'send', { conversationId: sendRaceTarget.id, text: 'race payload', expectedStateSeq: sendSeq }, 409, 'state_seq_conflict', helmxCaller.id)
    await sendHook.entered
    await k.conversations.updateConversation(sendRaceTarget.id, { title: 'Advanced Mid-Send' })
    sendHook.release()
    await sendRace
    assert.equal((await k.conversations.getConversationDetail(sendRaceTarget.id)).entries.some((e) => JSON.stringify(e).includes('race payload')), false)

    // 3. Mid-await harness.conversation barrier races across all 7 mutations
    const raceOps = {
      send: { text: 'race inject' },
      update: { title: 'race overwrite' },
      reset: { handoff: 'race wipe' },
      compact: { instructions: 'race compact' },
      continue: {}, abort: {}, delete: {},
    }
    for (const [act, fields] of Object.entries(raceOps)) {
      const target = await k.conversations.createConversation({ ownedBy: 'human' })
      const seqBefore = target.stateChangeSeq
      const barrier = pauseLookup(t, k, 'conversation', target.id)
      const p = postErr(k, 'conversations', act, { ...fields, conversationId: target.id, expectedStateSeq: seqBefore }, 409, 'state_seq_conflict', helmxCaller.id)
      await barrier.entered
      const askId = `race-bump-${act}-${target.id}`
      k.asks.createAsk({ id: askId, conversationId: target.id, title: 'Bump', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } } }).catch(() => {})
      await waitFor(() => k.conversations.getConversation(target.id).stateChangeSeq > seqBefore)
      const seqAfter = k.conversations.getConversation(target.id).stateChangeSeq
      barrier.release()
      await p
      const current = k.conversations.getConversation(target.id)
      assert.equal(current.stateChangeSeq, seqAfter, act)
      if (act === 'update') assert.equal(current.title, '')
      if (act === 'send') {
        const { entries } = await k.conversations.getConversationDetail(target.id, { limit: 20 })
        assert.equal(entries.filter((e) => e.kind === 'helmx.input').length, 0)
      }
      await k.asks.cancelAsk(askId, 'cancelled')
    }

    // 4. Mid-await harness.submission barrier race on withdraw
    const turnGate = deferred<void>()
    const wTarget = await k.conversations.createConversation({ title: 'Withdraw Race', ownedBy: 'human' })
    k.__faux.setResponses([(async () => { await turnGate.promise; return fauxAssistantMessage('first ok') }) as never, fauxAssistantMessage('queued survives')])
    await k.conversations.submitInput(wTarget.id, 'hold')
    await waitFor(() => k.conversations.getConversation(wTarget.id).status === 'working')
    const queued = await k.conversations.submitInput(wTarget.id, 'queued item', { whenBusy: 'followUp' })
    assert.equal(queued.status, 'accepted')
    const wSeq = k.conversations.getConversation(wTarget.id).stateChangeSeq
    const sub = pauseLookup(t, k, 'submission')
    try {
      const attempt = postErr(k, 'conversations', 'withdraw', { conversationId: wTarget.id, submissionId: Number(queued.submissionId), expectedStateSeq: wSeq }, 409, 'state_seq_conflict', helmxCaller.id)
      await sub.entered
      await k.conversations.updateConversation(wTarget.id, { title: 'Withdraw Bumped' })
      sub.release()
      await attempt
    } finally {
      sub.release()
      turnGate.resolve()
      await k.conversations.waitForIdle(wTarget.id).catch(() => {})
    }
    assert.equal(await k.conversations.getLastAssistantText(wTarget.id), 'queued survives')

    // 5. Mutations without expectedStateSeq succeed (both via action and direct undefined guard)
    const absent = { assertBeforeCommit: undefined }
    const noGuard = await k.conversations.createConversation({ title: 'absent guard', ownedBy: 'human' })
    for (const [act, payload] of [
      ['update', { conversationId: noGuard.id, title: 'renamed without guard' }],
      ['runtime_model', { conversationId: noGuard.id, model: 'faux/faux-1' }],
      ['reset', { conversationId: noGuard.id }],
      ['abort', { conversationId: noGuard.id }],
    ] as const) {
      await postOk(k, 'conversations', act, payload)
    }
    assert.equal(k.conversations.getConversation(noGuard.id).title, 'renamed without guard')
    await k.conversations.updateConversation(noGuard.id, { title: 'direct absent guard' }, absent)
    assert.equal(k.conversations.getConversation(noGuard.id).title, 'direct absent guard')
    await k.conversations.setConversationRuntimeModel(noGuard.id, null, absent)
    await k.conversations.abortConversation(noGuard.id, absent)
    await k.conversations.deleteConversation(noGuard.id, absent)
    assert.equal(k.conversations.listConversations().some((c) => c.id === noGuard.id), false)
  })

  it('counts model overrides by profile without projecting archived or unrelated conversations', async (t) => {
    const k = await useCoreRuntime(t)
    const live = await k.conversations.createConversation({ title: 'live override', model: 'faux/faux-1' })
    await k.conversations.createConversation({ title: 'old override', model: 'faux/faux-1', tags: [ARCHIVED_TAG] })
    await expectApi(k, 'PUT', `/api/conversations/${live.id}/runtime-model`, { model: 'faux/faux-1' })
    const list = vi.spyOn(k.conversations, 'listConversations')
    const counts = { sessionOverrideCount: 1, tempOverrideCount: 1 }
    assert.deepEqual(await expectApi(k, 'GET', '/api/models/override-counts'), counts)
    assert.deepEqual(await postOk(k, 'models', 'override_counts', { profileId: live.profileId }), counts)
    assert.deepEqual(await expectApi(k, 'GET', '/api/models/override-counts?profileId=missing'), { sessionOverrideCount: 0, tempOverrideCount: 0 })
    assert.equal(list.mock.calls.length, 0)
  })

  it('single-source parity across HTTP, core:* actions, schemas, runtime_model, bulk_delete, and grep', async (t) => {
    const k = await useCoreRuntime(t)

    // 1. Profile CRUD single source + disabled model 409 + default lock 403
    await k.models.setDisabledModels('faux', ['faux-2'])
    await apiErr(k, 'POST', '/api/profiles', 409, 'model_disabled', { id: 'blocked-http', model: 'faux/faux-2' })
    await postErr(k, 'profiles', 'create', { id: 'blocked-action', model: 'faux/faux-2' }, 409, 'model_disabled')
    await postOk(k, 'profiles', 'create', { id: 'align-role', name: 'Align Role', model: 'faux/faux-1' })
    const boundConv = await k.conversations.createConversation({ title: 'Bound', profileId: 'align-role' })
    assert.equal(boundConv.model, 'faux/faux-1')
    await postErr(k, 'profiles', 'update', { id: 'align-role', model: 'faux/faux-2' }, 409, 'model_disabled')
    await k.models.setDisabledModels('faux', [])
    await postOk(k, 'profiles', 'update', { id: 'align-role', model: 'faux/faux-2' })
    assert.equal(k.conversations.getConversation(boundConv.id).model, 'faux/faux-2')
    await k.conversations.updateConversation(1, { profileId: 'align-role' })
    await apiErr(k, 'DELETE', '/api/profiles/assistant', 403, 'profile_default_locked')
    await postErr(k, 'profiles', 'delete', { id: 'assistant' }, 403, 'profile_default_locked')

    // 2. Model defaults cross-field validation & snapshot parity
    for (const bad of [{ modelThinking: 'faux/faux-1' }, { modelThinkingLevel: 'high' }, { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high', modelThinkingLevels: { 'faux/faux-1': 'low' } }]) {
      await apiErr(k, 'PUT', '/api/models/default', 400, 'validation_error', bad)
      await postErr(k, 'models', 'default', bad, 400, 'validation_error')
      await assert.rejects(() => updateModelDefaults(k.models, bad), isHelmxError('validation_error', 400))
    }
    await postOk(k, 'models', 'default', { model: 'faux/faux-1', modelThinking: 'faux/faux-1', modelThinkingLevel: 'medium' })
    const directDef = await getModelDefaults(k.models)
    assert.deepEqual(await expectApi(k, 'GET', '/api/models/default'), directDef)
    assert.deepEqual(await postOk(k, 'models', 'default_get', {}), directDef)
    assert.equal(directDef.defaultModel, 'faux/faux-1'); assert.equal(directDef.modelThinkingLevels['faux/faux-1'], 'medium')

    // 3. Plugin config redaction & doctor target resolution parity
    const leaked = 'sk-embedded-in-note-secret-98765'
    k.stash.addRedaction(leaked)
    await k.plugins.register({
      id: 'test:parity-cfg', name: 'Parity Config',
      definePlugin: (ctx) => {
        ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
          token: { type: 'string', 'x-helmx': { secret: true } },
          settings: { type: 'object', additionalProperties: false, properties: {
            note: { type: 'string', default: '' },
            retries: { type: 'integer', minimum: 0, default: 3 },
          } },
        } })
      },
    })
    const configUrl = '/api/plugins/test%3Aparity-cfg/config'
    await expectApi(k, 'PUT', configUrl, { values: { token: 'super-secret-token', settings: { note: `ref ${leaked}`, retries: 5 } } })
    await postOk(k, 'plugins', 'config_set', { id: 'test:parity-cfg', values: { settings: { retries: null } } })
    const httpCfg = await expectApi(k, 'GET', configUrl)
    assert.deepEqual(httpCfg, await postOk(k, 'plugins', 'config_get', { id: 'test:parity-cfg' }))
    assert.deepEqual(httpCfg.values, { token: '******', settings: { note: 'ref [REDACTED]', retries: 3 } })
    assert.deepEqual(httpCfg.sources, { token: 'configured', settings: { note: 'configured', retries: 'default' } })
    assert.equal(JSON.stringify(httpCfg).includes(leaked), false)
    for (const values of [{ settings: { retries: -1 } }, { token: '', settings: { retries: 8 } }]) {
      await apiErr(k, 'PUT', configUrl, 400, 'validation_error', { values })
      await postErr(k, 'plugins', 'config_set', { id: 'test:parity-cfg', values }, 400, 'validation_error')
    }
    assert.deepEqual(await expectApi(k, 'GET', configUrl), httpCfg)
    for (const bad of [{}, { path: './relative-plugin' }, { path: '/abs/plugin', id: 'test:parity-cfg' }]) {
      await apiErr(k, 'POST', '/api/plugins/doctor', 400, 'validation_error', bad)
      await postErr(k, 'plugins', 'doctor', bad, 400, 'validation_error')
    }

    // 4. Search empty query & conversations.get schema/HTTP parity + artifacts_list recall
    for (const empty of ['', '   ', '\u0000']) {
      await apiErr(k, 'GET', `/api/search?q=${encodeURIComponent(empty)}`, 400, 'validation_error')
      await assert.rejects(() => k.conversations.search(empty), isHelmxError('validation_error', 400))
    }
    await postErr(k, 'conversations', 'search', { q: '\u0000' }, 400, 'validation_error')

    const manifests = k.plugins.listActions().filter((m) => m.pluginId === 'core:conversations')
    assert.deepEqual(manifests.map((m) => m.id), [
      'search', 'list', 'query', 'get', 'entry', 'queued_input', 'create', 'update', 'runtime_model', 'send', 'rewrite',
      'continue', 'withdraw', 'promote', 'abort', 'reset', 'compact', 'fork',
      'delete', 'bulk_delete', 'artifacts_list', 'grep',
    ])
    const getSchema = manifests.find((m) => m.id === 'get')!.inputSchema
    assertSchemaCompilable(getSchema)
    for (const ok of [{ conversationId: 1 }, { conversationId: 1, limit: 10 }, { conversationId: 1, turns: 2 }, { conversationId: 1, limit: 10, view: 'compact' }]) {
      validateOrThrow(getSchema, ok, 'core:conversations.get')
    }
    for (const bad of [{ conversationId: 1, limit: 10, turns: 2 }, { conversationId: 1, view: 'raw' }]) {
      assert.throws(() => validateOrThrow(getSchema, bad, 'core:conversations.get'), isHelmxError('validation_error', 400))
    }
    for (const bad of [
      { view: 'dialogue', limit: 1 }, { view: 'outline', q: ' ' }, { view: 'full', q: 'body' },
      { view: 'process' }, { view: 'process', fromEntryId: 3, throughEntryId: 1 }, { fromEntryId: 1 },
      { view: 'process', fromEntryId: 1, throughEntryId: 2, turns: 1 }, { view: 'summary', q: 'q' },
    ]) {
      await postErr(k, 'conversations', 'get', { conversationId: 1, ...bad }, 400, 'validation_error')
      const query = new URLSearchParams(Object.entries(bad).map(([key, value]) => [key, String(value)]))
      await apiErr(k, 'GET', `/api/conversations/1?${query}`, 400, 'validation_error')
    }
    await postOk(k, 'conversations', 'get', { conversationId: 1, turns: 2 })
    await postOk(k, 'conversations', 'get', { conversationId: 1, limit: 10, view: 'compact' })
    await expectApi(k, 'GET', '/api/conversations/1?limit=10&view=compact')
    const summary = await expectApi(k, 'GET', '/api/conversations/1?view=summary')
    assert.deepEqual(summary, await postOk(k, 'conversations', 'get', { conversationId: 1, view: 'summary' }))
    assert.equal(summary.entries, undefined)
    await apiErr(k, 'GET', '/api/conversations/1?view=summary&limit=1', 400, 'validation_error')
    await postErr(k, 'conversations', 'get', { conversationId: 1, view: 'bogus' }, 400, 'validation_error')
    await postErr(k, 'conversations', 'get', { conversationId: 1, limit: 10, turns: 2 }, 400, 'validation_error')

    // Mutation target schemas, order, CLI mapping, prompt hiding, outputs
    const posInt: JsonSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
    const nonNegInt: JsonSchema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
    const okOut: JsonSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: true }
    const subOut: JsonSchema = { type: 'object', properties: { submissionId: { type: 'string' } }, required: ['submissionId'], additionalProperties: true }
    const objOut: JsonSchema = { type: 'object' }
    const specs: Array<[string, string[], JsonSchema, string[], Record<string, JsonSchema>?, Record<string, unknown>?]> = [
      ['update', ['conversations', 'update'], objOut, ['conversationId'], { expectedScope: {} }],
      ['runtime_model', ['conversations', 'runtime-model'], objOut, ['conversationId', 'model'], undefined, { model: 'faux/faux-1' }],
      ['send', ['send'], subOut, ['conversationId', 'text'], { wait: { type: 'boolean' } }, { text: 'hello' }],
      ['continue', ['conversations', 'continue'], subOut, ['conversationId'], { wait: { type: 'boolean' } }],
      ['withdraw', ['conversations', 'withdraw'], objOut, ['conversationId', 'submissionId'], undefined, { submissionId: 1 }],
      ['promote', ['conversations', 'promote'], objOut, ['conversationId', 'submissionId'], undefined, { submissionId: 1 }],
      ['queued_input', ['conversations', 'queued-input'], objOut, ['conversationId', 'submissionId'], undefined, { submissionId: 1 }],
      ['abort', ['abort'], okOut, ['conversationId']],
      ['reset', ['conversations', 'reset'], objOut, ['conversationId']],
      ['compact', ['conversations', 'compact'], objOut, ['conversationId']],
      ['delete', ['conversations', 'delete'], okOut, ['conversationId'], { expectedScope: { type: 'string' } }],
    ]
    for (const [id, cli, _out, req, controls, body = {}] of specs) {
      const m = manifests.find((x) => x.id === id)!
      const label = `core:conversations.${id}`
      assert.equal(m.exposeToPrompt, false); assert.deepEqual(m.cli?.command, cli); assertSchemaCompilable(m.outputSchema!)
      assert.equal(m.inputSchema.type, 'object'); assert.deepEqual(m.inputSchema.required, req); assert.equal(m.inputSchema.additionalProperties, false)
      const props = m.inputSchema.properties as Record<string, JsonSchema>
      assert.deepEqual(props.conversationId, posInt); assert.deepEqual(props.expectedStateSeq, nonNegInt)
      const ctrlKeys = Object.keys(controls ?? {})
      assert.deepEqual(Object.keys(props).slice(0, 2 + ctrlKeys.length), ['conversationId', ...ctrlKeys, 'expectedStateSeq'])
      for (const [ck, cs] of Object.entries(controls ?? {})) assert.equal(props[ck]?.type, cs.type)
      if (id === 'abort') assert.deepEqual(props, { conversationId: posInt, expectedStateSeq: nonNegInt })
      assertSchemaCompilable(m.inputSchema)
      validateOrThrow(m.inputSchema, { ...body, conversationId: 1 }, label)
      validateOrThrow(m.inputSchema, { ...body, conversationId: 1, expectedStateSeq: 0 }, label)
      for (const bad of [{ ...body }, { ...body, conversationId: 0 }, { ...body, conversationId: 1, expectedStateSeq: -1 }, { ...body, conversationId: 1, expectedStateSeq: 1.5 }, { ...body, conversationId: 1, unexpected: true }]) {
        assert.throws(() => validateOrThrow(m.inputSchema, bad, label), isHelmxError('validation_error', 400))
      }
    }

    // 5. artifacts_list parity & helmx recall
    const art = await k.services.artifacts.writeUploaded(1, { name: 'timeline-note.txt', bytes: Buffer.from('hello artifact', 'utf8'), mimeType: 'text/plain' })
    const artList = (await postOk(k, 'conversations', 'artifacts_list', { conversationId: 1 })) as Array<{ id: string }>
    assert.ok(artList.every((artifact) => !Object.hasOwn(artifact, 'path')))
    assert.deepEqual(artList, await expectApi(k, 'GET', '/api/conversations/1/artifacts'))
    assert.ok(artList.some((item) => item.id === art.id))
    const helmxCaller = await k.conversations.createConversation({ title: 'watchdog-recall', ownedBy: 'helmx' })
    const recallArts = (await k.plugins.invokeAction('core:conversations', 'artifacts_list', { conversationId: 1 }, { conversationId: helmxCaller.id }, { surface: 'run_action' })) as Array<{ id: string }>
    assert.ok(recallArts.some((item) => item.id === art.id))

    // 6. runtime_model & bulk_delete parity, ask_pending 409, self-delete atomicity
    const humanTarget = await k.conversations.createConversation({ title: 'human-target', ownedBy: 'human' })
    const helmxA = await k.conversations.createConversation({ title: 'helmx-a', ownedBy: 'helmx' })
    const helmxB = await k.conversations.createConversation({ title: 'helmx-b', ownedBy: 'helmx' })
    const helmxParent = await k.conversations.createConversation({ title: 'helmx-parent', ownedBy: 'helmx' })
    const descendant = await k.conversations.createConversation({ title: 'human-child', parentConversationId: helmxParent.id, ownedBy: 'human' })

    const seqBefore = k.conversations.getConversation(humanTarget.id).stateChangeSeq
    const setHttp = await expectApi(k, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, { model: 'faux/faux-1', resetOnRunEnd: true })
    assert.equal(setHttp.runtimeModelOverride, true); assert.equal(setHttp.stateChangeSeq, seqBefore)
    const clrHttp = await expectApi(k, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, { model: null })
    assert.equal(clrHttp.runtimeModelOverride, undefined); assert.equal(clrHttp.stateChangeSeq, seqBefore)

    const askP = k.asks.createAsk({ id: 'ask-rt-model-1', conversationId: humanTarget.id, ownerPluginId: 'test:ask-owner', title: 'Pending', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } }, expectedStateSeq: seqBefore })
    await waitFor(() => k.conversations.getConversation(humanTarget.id).status === 'blocked')
    await apiErr(k, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, 409, 'ask_pending', { model: 'faux/faux-1' })
    await postErr(k, 'conversations', 'runtime_model', { conversationId: humanTarget.id, model: 'faux/faux-1' }, 409, 'ask_pending')
    await k.asks.cancelAsk('ask-rt-model-1', 'cancelled'); await askP

    assert.equal((await postOk(k, 'conversations', 'runtime_model', { conversationId: humanTarget.id, model: 'faux/faux-1' }, helmxCaller.id)).runtimeModelOverride, true)
    const procClear = await handleApi(new Request(`http://hub/api/conversations/${humanTarget.id}/runtime-model`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: null }),
    }), k as never, undefined, { authKind: 'process', processScope: { nodeId: 'local', conversationId: helmxCaller.id } })
    assert.equal(procClear.status, 200)
    assert.equal((await postOk(k, 'conversations', 'runtime_model', { conversationId: helmxA.id, model: 'faux/faux-1', expectedStateSeq: k.conversations.getConversation(helmxA.id).stateChangeSeq }, helmxCaller.id)).runtimeModelOverride, true)
    await postErr(k, 'conversations', 'runtime_model', { conversationId: helmxA.id, model: null, expectedStateSeq: 9999 }, 409, 'state_seq_conflict', helmxCaller.id)

    for (const [cid, ids] of [[1, [helmxA.id, 1]], [helmxCaller.id, [helmxA.id, helmxCaller.id]]] as const) {
      await postErr(k, 'conversations', 'bulk_delete', { ids: [...ids] }, 409, 'self_mutation_forbidden', cid)
      assert.ok(k.conversations.getConversation(helmxA.id))
    }
    await postErr(k, 'conversations', 'delete', { conversationId: helmxParent.id }, 409, 'self_mutation_forbidden', descendant.id)
    await postErr(k, 'conversations', 'bulk_delete', { ids: [helmxA.id, helmxParent.id] }, 409, 'self_mutation_forbidden', descendant.id)
    assert.ok(k.conversations.getConversation(helmxA.id) && k.conversations.getConversation(descendant.id))
    const archived = await k.conversations.createConversation({ tags: ['helmx:archived'] })
    const ordinary = await k.conversations.createConversation({})
    const guarded = await postOk(k, 'conversations', 'bulk_delete', { ids: [archived.id, ordinary.id], expectedArchived: false }, helmxCaller.id)
    assert.deepEqual(guarded.deleted, [ordinary.id])
    assert.equal(guarded.failures[0].code, 'archive_state_conflict')
    assert.equal(guarded.failures[0].id, archived.id)
    assert.ok(k.conversations.getConversation(archived.id))
    const bulk = await postOk(k, 'conversations', 'bulk_delete', { ids: [helmxA.id, humanTarget.id, helmxParent.id, helmxB.id, 999999] }, helmxCaller.id)
    assert.deepEqual(bulk.deleted, [helmxA.id, humanTarget.id, helmxParent.id, helmxB.id])
    assert.equal(bulk.failures.length, 1); assert.equal(bulk.failures[0].id, 999999); assert.equal(bulk.failures[0].code, 'not_found')
  })

  it('returns driveable submission IDs and applies CAS to model changes and rewrites', async (t) => {
    const k = await useCoreRuntime(t)
    const target = await k.conversations.createConversation({ title: 'write contracts' })
    k.__faux.setResponses([fauxAssistantMessage('initial'), fauxAssistantMessage('rewritten')])
    const completed = await postOk(k, 'conversations', 'send', {
      conversationId: target.id, text: 'original', model: 'faux/faux-1', modelScope: 'session',
      expectedStateSeq: target.stateChangeSeq, wait: true,
    })
    assert.equal(completed.status, 'completed')
    assert.ok(Number.isSafeInteger(completed.submissionId) && Number.isSafeInteger(completed.entryId))
    const detail = await k.conversations.getConversationDetail(target.id, { view: 'full' })
    const priorInputId = Number(detail.entries.find((entry) => entry.kind === 'helmx.input')!.id)
    const rewrite = { conversationId: target.id, entryId: priorInputId, text: 'replacement' }
    await postErr(k, 'conversations', 'rewrite', { ...rewrite, expectedStateSeq: target.stateChangeSeq }, 409, 'state_seq_conflict')
    const rewriteHook = await pauseInput(t, k, 'test:rewrite-cas', ({ input }) => input.text === 'stale rewrite')
    const stale = postErr(k, 'conversations', 'rewrite', {
      ...rewrite, text: 'stale rewrite', expectedStateSeq: k.conversations.getConversation(target.id).stateChangeSeq,
    }, 409, 'state_seq_conflict')
    await rewriteHook.entered
    try { await k.conversations.updateConversation(target.id, { title: 'changed while editing' }) }
    finally { rewriteHook.release() }
    await stale
    assert.equal((await k.conversations.getConversationEntry(target.id, priorInputId)).kind, 'helmx.input')
    assert.equal((await postOk(k, 'conversations', 'rewrite', {
      ...rewrite, expectedStateSeq: k.conversations.getConversation(target.id).stateChangeSeq, wait: true,
    })).text, 'rewritten')
    await assert.rejects(() => k.conversations.getConversationEntry(target.id, priorInputId), { code: 'not_found' })
    await k.plugins.register({ id: 'test:handle-submission', definePlugin(ctx) { ctx.hook.onInput(() => ({ action: 'handled' })) } })
    assert.deepEqual(await postOk(k, 'conversations', 'send', { conversationId: target.id, text: 'handled', wait: true }), { status: 'handled' })
  })

  it('rewrites direct inputs owned by the target conversation, including earlier turns after a fork', async (t) => {
    const k = await useCoreRuntime(t)
    const service = k.conversations
    const parent = await service.createConversation({ title: 'Fork source' })
    k.__faux.setResponses(Array.from({ length: 7 }, () => fauxAssistantMessage('reply')))
    const send = async (id: number, text: string) => {
      await submitAndWait(service, id, text)
      const detail = await service.getConversationDetail(id, { view: 'full' })
      return detail.entries.findLast((e) => e.kind === 'helmx.input')!
    }
    const beforeAnchor = await send(parent.id, 'inherited earlier turn')
    const anchor = await send(parent.id, 'inherited anchor')
    const fork = await service.forkConversation(parent.id, { entryId: anchor.id })
    assert.deepEqual(fork.forkedFrom, { conversationId: parent.id, entryId: anchor.id })
    const rewrite = (entryId: number, text: string) => ({
      conversationId: fork.id, entryId, text, expectedStateSeq: service.getConversation(fork.id).stateChangeSeq,
    })
    for (const entry of [beforeAnchor, anchor]) {
      assert.equal((await service.getConversationEntry(fork.id, entry.id)).id, entry.id)
      await postErr(k, 'conversations', 'rewrite', rewrite(entry.id, 'refused'), 409, 'entry_before_fork_anchor')
      assert.deepEqual(await service.getConversationEntry(fork.id, entry.id), entry)
    }

    const raw = (await harnessOf(k).conversation(fork.id as never, BACKGROUND_CONTEXT))!
    await raw.submit({ type: 'input', content: 'unstamped SDK input' }, BACKGROUND_CONTEXT)
    await service.waitForIdle(fork.id)
    const unstamped = (await service.getConversationDetail(fork.id, { view: 'full' })).entries.find((e) => e.kind === 'pi.user')!
    assert.ok(unstamped)
    await postErr(k, 'conversations', 'rewrite', rewrite(unstamped.id, 'refused'), 400, 'entry_not_editable')

    const earlier = await send(fork.id, 'first local input')
    const later = await send(fork.id, 'later local input')
    assert.ok(earlier.id > anchor.id && later.id > earlier.id)
    await postErr(k, 'conversations', 'rewrite', rewrite(earlier.id, 'self overwrite'), 409, 'self_mutation_forbidden', fork.id)
    const replacement = await postOk(k, 'conversations', 'rewrite', { ...rewrite(earlier.id, 'cross-session replacement'), wait: true }, parent.id)
    assert.equal(replacement.status, 'completed')
    const history = await service.getConversationDetail(fork.id, { view: 'full' })
    assert.ok(history.entries.some((e) => e.id === anchor.id))
    assert.ok(history.entries.every((e) => e.id !== earlier.id && e.id !== later.id))
    assert.equal((history.entries.findLast((e) => e.kind === 'helmx.input')!.data as { origin: string }).origin, 'agent')
    assert.deepEqual(await service.getConversationEntry(parent.id, anchor.id), anchor)
  })

  it('core:conversations.grep redacts secrets, honors reset/pagination, and resolves core:conversation pointer refs', async (t) => {
    const k = await useCoreRuntime(t)
    const secretVal = 'ghp_GREP_SUPER_SECRET_999'
    k.stash.addRedaction(secretVal)
    const conv = await k.conversations.createConversation({ title: 'Grep Target Thread', profileId: 'assistant' })
    const other = await k.conversations.createConversation({ title: 'Consumer Thread', profileId: 'assistant' })
    const art = await k.services.artifacts.writeUploaded(conv.id, { name: 'build-error.log', bytes: Buffer.from('ECONNREFUSED on port 5432', 'utf8'), mimeType: 'text/plain' })

    k.__faux.setResponses([
      fauxAssistantMessage('Pre-reset reply with needle_alpha and ' + secretVal),
      fauxAssistantMessage([{ type: 'thinking', thinking: 'internal reasoning mentioning needle_think' }, { type: 'text', text: 'Post-reset reply #1 with needle_multi and needle_beta' }] as never),
      fauxAssistantMessage('Post-reset reply #2 with needle_multi'),
      fauxAssistantMessage('Post-reset reply #3 with needle_multi'),
    ])
    await submitAndWait(k.conversations, conv.id, `Investigate pre_reset_marker ${secretVal}`, { origin: 'human' })
    await k.conversations.resetConversation(conv.id)
    for (const msg of ['Turn 2 mentions needle_multi and needle_beta', 'Turn 3 mentions needle_multi again', 'Turn 4 mentions needle_multi once more']) {
      await submitAndWait(k.conversations, conv.id, msg, { origin: 'human' })
    }

    const target = { conversationIds: [conv.id, other.id] }
    const grep = (options: Record<string, unknown>) => expectApi(k, 'POST', '/api/conversations/grep', { ...target, ...options })
    assert.equal((await grep({ pattern: 'needle_think' })).hits.length, 0)
    const thinkingQuery = { pattern: 'needle_think', roles: ['thinking'] }
    const think = await grep(thinkingQuery)
    assert.deepEqual(think, await postOk(k, 'conversations', 'grep', { ...target, ...thinkingQuery }))
    assert.equal(think.hits.length, 1)
    assert.equal(think.hits[0].role, 'thinking')
    assert.ok(think.hits[0].summary.includes('needle_think'))
    assert.equal((await grep({ pattern: secretVal })).hits.length, 0)
    assert.equal((await grep({ pattern: 'pre_reset_marker' })).hits.length, 1)
    assert.equal((await grep({ pattern: 'pre_reset_marker', afterResetOnly: true })).hits.length, 0)

    const current = (options: Record<string, unknown>, cid = conv.id) => postOk(k, 'conversations', 'grep', options, cid)
    const old = { pattern: 'pre_reset_marker' }
    assert.equal((await current(old)).hits.length, 0)
    assert.equal((await current({ ...old, afterResetOnly: false })).hits.length, 1)
    assert.equal((await current({ ...old, conversationIds: [conv.id] }, other.id)).hits.length, 1)
    await apiErr(k, 'POST', '/api/conversations/grep', 400, 'validation_error', old)
    await postErr(k, 'conversations', 'grep', old, 400, 'validation_error')
    await postErr(k, 'conversations', 'grep', { ...old, conversationIds: [] }, 400, 'validation_error', conv.id)

    const query = { pattern: 'needle_multi', roles: ['user'], limit: 1 }
    const page = await current(query)
    assert.equal(page.hits[0].conversationId, conv.id)
    assert.ok(page.nextCursor)
    const more = { ...query, cursor: page.nextCursor }
    const earlier = (await current(more)).hits[0]
    assert.ok(earlier.entryId < page.hits[0].entryId)
    await postErr(k, 'conversations', 'grep', more, 400, 'validation_error', other.id)
    await postErr(k, 'conversations', 'grep', { ...more, afterResetOnly: false }, 400, 'validation_error', conv.id)

    const fork = await k.conversations.forkConversation(conv.id, { entryId: earlier.entryId })
    const recalled = await runActionTool(k, { actionId: 'core:conversations.grep', input: query }, fork.id)
    assert.ok(!recalled.isError, recalled.text)
    const [hit] = JSON.parse(recalled.text).hits
    assert.equal(hit.conversationId, fork.id)
    assert.equal(hit.entryId, earlier.entryId)
    const ref = { conversationId: hit.conversationId, entryId: hit.entryId }
    assert.equal((await postOk(k, 'conversations', 'entry', ref)).data.origin, 'human')
    for (const params of [{ view: 'dialogue', turns: 1 }, { view: 'outline', q: 'needle_multi' },
      { view: 'process', fromEntryId: hit.entryId, throughEntryId: hit.entryId }]) {
      const page = await postOk(k, 'conversations', 'get', { conversationId: fork.id, ...params })
      const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]))
      const viaHttp = await expectApi(k, 'GET', `/api/conversations/${fork.id}?${query}`)
      assert.deepEqual(viaHttp.entries, page.entries)
      if (params.view === 'outline') {
        assert.deepEqual(page.entries, [])
        assert.deepEqual(page.outline, viaHttp.outline)
        assert.equal(page.outline.at(-1).matchEntryId, hit.entryId)
      } else assert.ok(page.entries.some((row: { id: number }) => row.id === hit.entryId))
    }
    assert.equal((await postOk(k, 'conversations', 'get', { conversationId: fork.id, aroundEntryId: hit.entryId, limit: 1 })).entries[0].id, hit.entryId)

    const gp1 = await grep({ pattern: 'needle_multi', limit: 1 })
    assert.equal(gp1.hits.length, 1)
    assert.equal(gp1.hasMore, true)
    assert.equal(typeof gp1.nextCursor, 'string')
    const gp2 = await grep({ pattern: 'needle_multi', limit: 10, cursor: gp1.nextCursor })
    assert.ok(gp2.hits.length >= 1 && gp2.hits[0].entryId < gp1.hits[0].entryId)
    assert.deepEqual(await grep({ isError: false }), await postOk(k, 'conversations', 'grep', { ...target, isError: false }))
    for (const bad of [
      target, { ...target, afterResetOnly: true }, { conversationIds: [], pattern: 'needle' },
      { conversationIds: Array.from({ length: 21 }, (_, i) => i + 1), pattern: 'needle' },
      { ...target, roles: ['invalid'] }, { ...target, pattern: 'needle', regex: true },
    ]) {
      await apiErr(k, 'POST', '/api/conversations/grep', 400, 'validation_error', bad)
      await postErr(k, 'conversations', 'grep', bad, 400, 'validation_error')
    }
    const searchScope = { q: 'needle_multi', conversationId: conv.id, limit: 1 }
    const firstSearchPage = await expectApi(k, 'GET', `/api/search?q=needle_multi&conversationId=${conv.id}&limit=1`)
    assert.deepEqual(firstSearchPage, await postOk(k, 'conversations', 'search', searchScope))
    assert.equal(firstSearchPage.hits.length, 1)
    assert.equal(firstSearchPage.hasMore, true)
    assert.equal(typeof firstSearchPage.hits[0].entryId, 'number')

    k.__faux.setResponses([fauxAssistantMessage('Received pointer')])
    await submitAndWait(k.conversations, other.id, 'Inspect referenced thread', {
      origin: 'human',
      references: [{ provider: 'core:conversation', kind: 'conversation', id: String(conv.id), label: `#${conv.id} Grep Target Thread`, target: `conversation:${conv.id}` }],
    })
    const userEntry = (await k.conversations.getConversationDetail(other.id, { limit: 20 })).entries.find((e) => e.kind === 'helmx.input' || e.kind === 'pi.user')
    const modelJson = JSON.stringify(userEntry?.model ?? '')
    assert.ok(modelJson.includes('core:conversation') && modelJson.includes('core:conversations.grep') && modelJson.includes('build-error.log') && modelJson.includes(art.id))
    assert.ok(!modelJson.includes('needle_think'))
  })
})

describe('Read-only refresh gate (intent=query) on real core actions', () => {
  it('core:nodes.list is verified pure-read: manifest carries readOnly, runs under intent=query, while a write core action is refused 403 before any handler', async (t) => {
    const k = await useCoreRuntime(t)
    const nodes = k.plugins.listActions().find((m) => m.pluginId === 'core:nodes' && m.id === 'list')!
    assert.equal(nodes.readOnly, true)
    assert.equal(nodes.idempotent, true)

    // Pure-read core query: same node set with and without intent (live metrics such as uptime/mem are not compared)
    const nodeIds = (body: unknown): string[] => (body as Array<{ id: string }>).map((n) => n.id).sort()
    const plain = await apiCall(k, 'POST', '/api/actions/core%3Anodes/list', { input: {} })
    const listed = await apiCall(k, 'POST', '/api/actions/core%3Anodes/list?intent=query', { input: {} })
    assert.equal(listed.status, 200)
    assert.deepEqual(nodeIds(listed.body), nodeIds(plain.body))
    assert.ok(nodeIds(listed.body).includes('local'))

    // Every core action that is readOnly is also idempotent (readOnly ⇒ idempotent holds for the real catalog)
    for (const m of k.plugins.listActions()) {
      if (m.readOnly === true) assert.equal(m.idempotent, true, `${m.pluginId}.${m.id} readOnly without idempotent`)
    }

    // A write core action is refused under intent=query with the same 403 code, and nothing is written
    const before = await apiCall(k, 'POST', '/api/actions/core%3Anodes/forwards', { input: {} })
    assert.equal(before.status, 200)
    const refused = await apiCall(k, 'POST', '/api/actions/core%3Anodes/remove?intent=query', { input: { id: 'nonexistent-node' } })
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.code, 'action_not_read_only')
    // Refusal precedes the handler: an unknown node id would otherwise be a different error (404/400), proving the handler never ran
    const unguarded = await apiCall(k, 'POST', '/api/actions/core%3Anodes/remove', { input: { id: 'nonexistent-node' } })
    assert.notEqual(unguarded.code, 'action_not_read_only')

    // `intent` must be exactly one `query`; anything else — including an explicitly empty value or a repeated parameter —
    // is a 400 before dispatch. Absent vs empty are distinguished: only a true absence takes the default path.
    for (const q of ['?intent=Query', '?intent=', '?intent', '?intent=query&intent=', '?intent=query&intent=query']) {
      const bad = await apiCall(k, 'POST', `/api/actions/core%3Anodes/remove${q}`, { input: { id: 'nonexistent-node' } })
      assert.equal(bad.status, 400, q)
      assert.equal(bad.code, 'validation_error', q)
    }
    // A true absence (no parameter at all, or an unrelated parameter) is still the ordinary unrestricted path
    assert.notEqual((await apiCall(k, 'POST', '/api/actions/core%3Anodes/remove?other=1', { input: { id: 'nonexistent-node' } })).code, 'validation_error')
    assert.equal((await apiCall(k, 'POST', '/api/actions/core%3Anodes/list?other=1', { input: {} })).status, 200)

    // The gate does not borrow Plan Mode: it refuses on the plain user HTTP surface regardless of any conversation guard
    assert.equal((await apiCall(k, 'POST', '/api/actions/core%3Anodes/remove?intent=query', { input: { id: 'x' }, conversationId: 1 })).code, 'action_not_read_only')
  })
})
