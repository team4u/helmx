/**
 * HelmxStore durability tests over real SQLite: flush/close drain & fail-closed latch,
 * plugin doc/session-doc purges, Ask terminal restart consistency, atomic delete tombstones,
 * FTS trigram/short/mixed/phrase/ranking/filtering/rebuild-races/derived index recreation, timing fields,
 * clone isolation, corruption shape guards, and SqliteMirrorQueue.
 */
import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { HelmxError, type ConversationListSort, type ConversationSearchOptions, type SearchHit } from '@helmx/protocol'
import { FTS_SCHEMA_VERSION, FTS_SCHEMA_VERSION_KEY, openHelmxDatabase } from '../src/runtime/sqlite.js'
import { HelmxStore, summaryOf, type ConvMeta, type ConversationListPosition } from '../src/runtime/store.js'
import { parseStoredAskSpec } from '../src/runtime/store/ask-repo.js'
import { SqliteMirrorQueue } from '../src/runtime/store/write-queue.js'
import { MAX_SEARCH_QUERY_CHARS, MAX_SEARCH_TERMS, buildSearchSnippet } from '../src/runtime/fts-search.js'
import { assertRejectsCode, createBarrier, deferred, useTempDir } from './helpers.js'
import { failNextWrite, openTestStore, withRawDb } from './helpers/store-fixture.js'

const conv = (id: number, over: Partial<ConvMeta> = {}): ConvMeta => ({
  id, title: `conv-${id}`, profileId: 'default', tags: ['a'], parentConversationId: undefined,
  nodeId: 'local', cwd: '/tmp', model: 'm', thinkingLevel: '', unread: false, pinned: false,
  stateChangeSeq: 1, completionSeq: 0, runDurationMs: 0, createdAt: 1_000, touchedAt: over.createdAt ?? 1_000, touchThrough: 0, updatedAt: 1_000, ...over,
})

const askJson = (id: string, conversationId: number, over: Record<string, unknown> = {}) =>
  JSON.stringify({ id, conversationId, title: 't', status: 'pending', createdAt: 1, kind: 'approval', inputSchema: { type: 'object' }, initialValues: {}, ...over })

function assertValidHighlights(hit: SearchHit, expectedTerms: readonly string[]): void {
  assert.ok(Array.isArray(hit.highlights) && hit.highlights.length >= 1, `missing highlights: ${hit.snippet}`)
  const lowered = expectedTerms.map((t) => t.toLowerCase())
  let prevEnd = -1
  for (const r of hit.highlights) {
    assert.ok(Number.isInteger(r.start) && Number.isInteger(r.end) && r.start >= 0 && r.start < r.end && r.end <= hit.snippet.length && r.start > prevEnd)
    const slice = hit.snippet.slice(r.start, r.end).toLowerCase()
    assert.ok(lowered.some((t) => slice.includes(t)), `"${slice}" not in [${expectedTerms.join(', ')}]`)
    prevEnd = r.end
  }
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (n < 0xdc00 || n > 0xdfff) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) return true
  }
  return false
}

describe('HelmxStore durability layer (real SQLite)', () => {
  it('flush/close drain, doc/session-doc purges, Ask restart consistency, tombstone delete, seq monotonicity, clone isolation, parentToolCallId, and artifacts', async (t) => {
    const { dir, store, database, close, reopen } = await openTestStore(t, 'helmx-store-core-')
    assert.equal(await database.db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='helmx_conversation_tool_links'"), undefined)

    // Conv + plugin docs + session docs + parentToolCallId + Ask + artifacts + seq + clone isolation
    const mutated = conv(13, { tags: ['before'] })
    store.upsertConv(mutated); mutated.tags.push('after-mut')
    store.upsertConv(conv(7, { title: 'drain-me' }))
    store.upsertConv(conv(10)); store.indexFts(10, 1, 't', 'body text')
    store.upsertConv(conv(11, { title: 'to-delete' }))
    store.upsertConv(conv(20, { parentToolCallId: 'call-tool-3001' }))
    store.upsertConv(conv(21))
    const got13 = store.getConv(13)!; got13.tags.push('ext'); assert.deepEqual(store.getConv(13)?.tags, ['before'])

    store.putPluginDoc('p', 'k', '{"v":1}')
    store.putPluginDoc('__global', 'foo:records', '{"n":1}')
    store.putPluginDoc('__global', 'foo:cfg', '{"n":2}')
    store.putPluginDoc('__global', 'foo:bar:records', '{"n":3}')
    store.putPluginDoc('__global', 'conversation-ownership', '{}')
    store.putPluginDoc('__global', 'other:records', '{"n":4}')
    store.putPluginSessionDoc('foo', 'runs', 1, '{"a":1}')
    store.putPluginSessionDoc('foo', 'runs', 2, '{"a":2}')
    store.putPluginSessionDoc('foo', 'notes', 1, '{"b":1}')
    store.putPluginSessionDoc('foobar', 'runs', 1, '{"c":1}')

    store.putAsk({ id: 'ask-1', conversationId: 3, specJson: askJson('ask-1', 3), status: 'pending', createdAt: 100 })
    store.putAsk({ id: 'ask-del', conversationId: 11, specJson: askJson('ask-del', 11, { title: 'del' }), status: 'pending', createdAt: 50 })
    for (const [id, cid, kind, name, size, at] of [
      ['art-up', 1, 'upload', 'u.txt', 1, 10], ['art-reg', 1, 'registered', 'r.txt', 2, 20],
      ['art-sp', 1, 'spill', 's.txt', 3, 30], ['art-del', 11, 'upload', 'n', 1, 50],
    ] as const) {
      store.putArtifact({ id, conversationId: cid, kind, name, path: `artifacts/${cid}/${name}`, mimeType: 'text/plain', size, createdAt: at })
    }
    assert.throws(() => store.putArtifact({ id: 'bad', conversationId: 1, kind: 'bogus' as never, name: 'b', path: 'a', mimeType: 'text/plain', size: 1, createdAt: 1 }), HelmxError)
    store.indexFts(11, 1, 'to-delete', 'findme deleted conv')
    await store.flushPublic()

    // Exact prefix purge, session doc purge, Ask settlement, parentToolCallId clear/restore, deleteConv tombstone, seq monotonicity
    store.deleteGlobalPluginDocs('foo')
    assert.equal(store.getPluginDoc('__global', 'foo:records'), undefined)
    assert.equal(store.getPluginDoc('__global', 'foo:cfg'), undefined)
    assert.equal(store.getPluginDoc('__global', 'foo:bar:records'), '{"n":3}')
    assert.equal(store.getPluginDoc('__global', 'conversation-ownership'), '{}')
    store.deleteGlobalPluginDocs('foo:bar')
    assert.equal(store.getPluginDoc('__global', 'foo:bar:records'), undefined)

    store.deletePluginSessionDocs('foo')
    assert.equal(store.getPluginSessionDoc('foo', 'runs', 1), undefined)
    assert.equal(store.getPluginSessionDoc('foo', 'notes', 1), undefined)
    assert.equal(store.getPluginSessionDoc('foobar', 'runs', 1), '{"c":1}')
    assert.deepEqual(store.listPluginSessionDocConversations('foo', 'runs'), [])

    const settledSpec = askJson('ask-1', 3, { status: 'answered' })
    store.putAsk({ id: 'ask-1', conversationId: 3, specJson: settledSpec, status: 'answered', resultJson: JSON.stringify({ answers: { name: 'v' } }), createdAt: 100, settledAt: 200 })

    store.upsertConv(conv(20, { parentToolCallId: undefined })); await store.flushPublic()
    assert.equal((await database.db.get<{ parent_tool_call_id: string | null }>('SELECT parent_tool_call_id FROM helmx_conversations WHERE id = 20'))?.parent_tool_call_id, null)
    store.upsertConv(conv(20, { parentToolCallId: 'call-tool-3001' }))

    store.deleteConv(11)
    assert.equal(store.getConv(11), undefined); assert.ok(store.isDeleted(11))
    assert.equal(store.listAsks().filter((a) => a.conversationId === 11).length, 0)
    assert.equal(store.listArtifacts(11).length, 0)

    store.setEventSeq(10); store.setEventSeq(9); assert.equal(store.eventSeqNow, 10)
    assert.throws(() => store.setEventSeq(-1), HelmxError); assert.throws(() => store.setEventSeq(1.5), HelmxError)
    assert.throws(() => store.putPluginDoc('p', 'bad', '{not-json'), HelmxError)

    await close()
    await database.close() // idempotent close

    const r = await reopen()
    assert.equal(r.store.getConv(7)?.title, 'drain-me')
    assert.equal(r.store.getPluginDoc('p', 'k'), '{"v":1}')
    assert.equal(r.store.getPluginDoc('__global', 'foo:records'), undefined)
    assert.equal(r.store.getPluginDoc('__global', 'foo:bar:records'), undefined)
    assert.equal(r.store.getPluginDoc('__global', 'other:records'), '{"n":4}')
    assert.equal(r.store.getPluginSessionDoc('foo', 'runs', 1), undefined)
    assert.equal(r.store.getPluginSessionDoc('foobar', 'runs', 1), '{"c":1}')
    assert.deepEqual(JSON.parse((await r.database.db.get<{ tags: string }>('SELECT tags FROM helmx_conversations WHERE id = 13'))!.tags), ['before'])
    assert.equal((await r.database.db.get<{ value: number }>("SELECT value FROM helmx_seq WHERE key='events'"))?.value, 10)
    assert.equal((await r.store.search('body')).hits.length, 1)
    assert.equal(r.store.getConv(11), undefined); assert.ok(r.store.isDeleted(11))
    assert.equal((await r.store.search('findme')).hits.length, 0)
    assert.equal(r.store.getConv(20)?.parentToolCallId, 'call-tool-3001'); assert.equal(r.store.getConv(21)?.parentToolCallId, undefined)
    assert.deepEqual(r.store.listArtifacts(1).map((a) => [a.id, a.kind]), [['art-up', 'upload'], ['art-reg', 'registered'], ['art-sp', 'spill']])
    const askRow = r.store.getAsk('ask-1')!
    assert.equal(askRow.status, 'answered'); assert.equal(askRow.specJson, settledSpec); assert.equal(askRow.settledAt, 200)
    assert.equal(r.store.listAsks('pending').filter((a) => a.id === 'ask-1').length, 0)
    await r.close()

    // Corrupt artifact kind + corrupt plugin doc JSON reject on load
    for (const sql of [
      "INSERT INTO helmx_artifacts (id, conversation_id, kind, name, path, mime_type, size, created_at) VALUES ('art-c', 1, 'bad_kind', 'x', 'artifacts/1/x', 'text/plain', 1, 50)",
      "INSERT INTO helmx_plugin_docs (plugin_id, name, value, updated_at) VALUES ('x', 'y', '{broken', 0)",
    ]) {
      const subDir = useTempDir(t, 'helmx-corrupt-row-')
      const d = await openHelmxDatabase(subDir); await d.db.run(sql); await d.close()
      const d2 = await openHelmxDatabase(subDir); t.onTestFinished(() => d2.close().catch(() => {}))
      await assertRejectsCode(() => new HelmxStore(d2).load(), 'store_data_corrupted')
    }
    void dir
  })

  it('keeps conversation ordering current before flush and rebuilds it on reopen', async (t) => {
    const { store, close, reopen } = await openTestStore(t, 'helmx-store-conversation-order-')
    const row = conv(8, { createdAt: 300, updatedAt: 500 })
    store.upsertConv(row)
    store.upsertConv(conv(3, { createdAt: 400, updatedAt: 600 }))
    store.upsertConv(conv(12, { createdAt: 100, updatedAt: 500 }))
    store.upsertConv(conv(5, { createdAt: 400, updatedAt: 100 }))
    const ids = (sort: ConversationListSort, after?: ConversationListPosition) =>
      Array.from(store.scanConvs(sort, after), (meta) => meta.id)
    const recent = () => Array.from(store.scanConvsByRecency(), meta => meta.id)
    assert.deepEqual(recent(), [5, 3, 8, 12])
    store.setConversationTouch(12, 400, 1)
    store.setConversationTouch(8, 700, 1)
    assert.deepEqual(recent(), [8, 5, 3, 12])
    const updatedCursor = { value: 500, id: 12 }
    assert.deepEqual(ids('id'), [12, 8, 5, 3])
    assert.deepEqual(ids('createdAt'), [5, 3, 8, 12])
    assert.deepEqual(ids('createdAt', { value: 400, id: 5 }), [3, 8, 12])
    assert.deepEqual(ids('updatedAt'), [3, 12, 8, 5])
    assert.deepEqual(ids('updatedAt', updatedCursor), [8, 5])
    await store.flushPublic()

    store.upsertConv({ ...row, tags: ['helmx:archived'], pinned: true })
    const archive = Array.from(store.scanConvs('createdAt')).filter((meta) => meta.tags.includes('helmx:archived'))
    assert.deepEqual(archive.map((meta) => [meta.id, meta.pinned]), [[8, true]])
    store.upsertConv({ ...row, pinned: true })
    store.upsertConv(conv(3, { createdAt: 400, updatedAt: 300 }))
    store.advancePendingAskState(5)
    store.deleteConv(12)
    assert.deepEqual(recent(), [8, 5, 3])
    assert.deepEqual(ids('id', { value: 12, id: 12 }), [8, 5, 3])
    assert.deepEqual(ids('createdAt'), [5, 3, 8])
    assert.deepEqual(ids('updatedAt'), [5, 8, 3])
    assert.deepEqual(ids('updatedAt', updatedCursor), [8, 3])
    assert.equal(Array.from(store.scanConvs('createdAt')).some((meta) => meta.tags.includes('helmx:archived')), false)

    await close()
    const { store: restored } = await reopen()
    for (const sort of ['id', 'createdAt', 'updatedAt'] as const) {
      assert.deepEqual(Array.from(restored.scanConvs(sort), (meta) => meta.id), ids(sort))
    }
    assert.deepEqual(Array.from(restored.scanConvsByRecency(), meta => meta.id), [8, 5, 3])
    assert.deepEqual(Array.from(restored.scanConvs('updatedAt', updatedCursor), (meta) => meta.id), [8, 3])
    assert.ok(restored.getConv(8)?.pinned && restored.isDeleted(12))
  })

  it('checkpoints exchanges separately from CAS and stale administrative snapshots', async t => {
    const { store, close, reopen } = await openTestStore(t, 'helmx-store-touch-')
    const original = conv(1, { unread: true, stateChangeSeq: 8, completionSeq: 2 })
    store.upsertConv(original)
    const revision = store.conversationQueryRevision
    assert.equal(store.setConversationTouch(1, 3_000, 7), true)
    assert.equal(store.setConversationTouch(1, 3_000, 9), false)
    assert.equal(store.conversationQueryRevision, revision + 1)
    store.upsertConv({ ...original, pinned: true })
    assert.partialDeepStrictEqual(store.getConv(1), { ...original, pinned: true, touchedAt: 3_000, touchThrough: 9 })
    await close()
    const { store: restored } = await reopen()
    assert.deepEqual(restored.getConv(1), store.getConv(1))
    const summary = summaryOf({ meta: restored.getConv(1)!, status: 'done', pendingAskCount: 0 })
    assert.equal(summary.touchedAt, 3_000)
    assert.ok(!('touchThrough' in summary))
  })

  it('indexes loaded rows across capacity growth and shared-field cache evictions', async (t) => {
    const { database, close, reopen } = await openTestStore(t, 'helmx-store-conversation-cold-')
    await database.db.run(`
      WITH RECURSIVE rows(id) AS (SELECT 2 UNION ALL SELECT id + 2 FROM rows WHERE id < 1200)
      INSERT INTO helmx_conversations (id, title, tags, cwd, created_at, touched_at, updated_at)
      SELECT id, 'conversation-' || id, json_array('helmx:archived', 'tag-' || id), '/project/' || id, id, id, 1000 FROM rows
    `)
    await close()

    const { store } = await reopen()
    assert.deepEqual(store.getConv(2)?.tags, ['helmx:archived', 'tag-2'])
    assert.equal(store.getConv(1198)?.cwd, '/project/1198')
    const after = { id: 516, value: 1000 }
    const tail = Array.from(store.scanConvs('updatedAt', after), (meta) => meta.id)
    assert.equal(tail.length, 257)
    assert.deepEqual(tail.slice(0, 3), [514, 512, 510])
    assert.deepEqual(tail.slice(-3), [6, 4, 2])

    store.setLastEntryId(2, Number.MAX_SAFE_INTEGER)
    store.deleteConv(2)
    store.upsertConv(conv(1201, { cwd: '/new', tags: ['new'], createdAt: 3_000, updatedAt: 3_000 }))
    assert.equal(store.getConv(2), undefined)
    assert.equal(store.getConv(1201)?.lastEntryId, undefined)
    assert.deepEqual(Array.from(store.scanConvs('id', undefined, [2, 1201, 1200]), ({ id, cwd, tags }) => ({ id, cwd, tags })), [
      { id: 1201, cwd: '/new', tags: ['new'] },
      { id: 1200, cwd: '/project/1200', tags: ['helmx:archived', 'tag-1200'] },
    ])
  })

  it('streams parent edges in descending ID order before flush and after restart', async (t) => {
    const { store, database, close, reopen } = await openTestStore(t, 'helmx-store-conversation-parents-')
    store.upsertConv(conv(2, { createdAt: 50 }))
    store.upsertConv(conv(3, { parentConversationId: 2, createdAt: 40 }))
    store.upsertConv(conv(9, { parentConversationId: 3, createdAt: 30 }))
    store.upsertConv(conv(11, { parentToolCallId: 'orphan-tool-call', createdAt: 20 }))
    assert.deepEqual([...store.scanConversationParents()], [{ id: 9, parentConversationId: 3 }, { id: 3, parentConversationId: 2 }])
    await store.flushPublic()

    const children = store.conversationChildren(2)
    assert.deepEqual(children, [3])
    store.upsertConv(conv(3, { parentConversationId: 2, createdAt: 40, unread: true }))
    assert.ok(children === store.conversationChildren(2))
    store.upsertConv(conv(3, { createdAt: 40 }))
    assert.equal(store.conversationChildren(2), undefined)
    store.upsertConv(conv(11, { parentConversationId: 2, createdAt: 20 }))
    assert.deepEqual(store.conversationChildren(2), [11])
    assert.deepEqual(store.conversationChildren(3), [9])
    store.deleteConv(9)
    assert.equal(store.conversationChildren(3), undefined)
    assert.throws(() => store.upsertConv(conv(9)), isHelmxError('not_found', 404))
    assert.deepEqual([...store.scanConversationParents()], [{ id: 11, parentConversationId: 2 }])
    assert.deepEqual(Array.from(store.scanConvs('createdAt'), ({ id }) => id), [2, 3, 11])
    await store.flushPublic()

    // A stray mirror row cannot revive a durable tombstone on load.
    await database.db.run("INSERT INTO helmx_conversations (id, parent_conversation_id, cwd, created_at, touched_at, updated_at) VALUES (9, 3, '/stray', 500, 500, 500)")
    await close()
    const { store: restored } = await reopen()
    assert.ok(restored.isDeleted(9))
    assert.equal(restored.getConv(9), undefined)
    assert.deepEqual([...restored.scanConversationParents()], [{ id: 11, parentConversationId: 2 }])
    assert.deepEqual(restored.conversationChildren(2), [11])
    assert.deepEqual(Array.from(restored.scanConvs('createdAt'), ({ id }) => id), [2, 3, 11])
  })

  it('reads compact metadata synchronously while writes wait behind a SQLite transaction', async (t) => {
    const { store, database, close, reopen } = await openTestStore(t, 'helmx-store-conversation-pending-')
    const id = Number.MAX_SAFE_INTEGER - 1
    const row = conv(id, {
      title: 'old heading', tags: ['default', 'helmx:archived'], parentConversationId: 1, parentToolCallId: 'call-1',
      modelOverride: 'provider/model', thinkingLevelOverride: 'high', runStartedAt: 7_000,
      failureAckTaskId: id - 2, unread: true, pinned: true, runDurationMs: 8_000,
    })
    store.upsertConv(row)
    store.upsertConv(conv(1, { tags: row.tags }))
    store.indexFts(id, 1, row.title, 'find this transcript')
    await store.flushPublic()

    const entered = deferred<void>()
    const release = deferred<void>()
    const blocker = database.db.transaction(async (tx) => {
      entered.resolve()
      await release.promise
      const persisted = await tx.get<{ title: string; state_change_seq: number }>('SELECT title, state_change_seq FROM helmx_conversations WHERE id = ?', id)
      assert.deepEqual({ ...persisted }, { title: row.title, state_change_seq: row.stateChangeSeq })
    })
    await entered.promise
    const updated = { ...row, title: 'new heading', updatedAt: 10_000 }
    try {
      const revision = store.conversationQueryRevision
      store.setLastEntryId(id, 0)
      assert.equal(store.scanConvs('id').next().value?.lastEntryId, 0)
      store.setLastEntryId(id, id - 3)
      assert.equal(store.conversationQueryRevision, revision)
      assert.equal(store.setConvOwnership(id, 'helmx'), true)
      store.upsertConv(updated)
      store.advancePendingAskState(id)
      store.deleteConv(1)
      assert.equal(store.setConvOwnership(1, 'helmx'), false)
      const current = store.getConv(id)!
      assert.deepEqual(current, {
        ...updated, updatedAt: current.updatedAt, ownedBy: 'helmx', stateChangeSeq: row.stateChangeSeq + 1, lastEntryId: id - 3,
      })
      assert.ok(current.updatedAt > updated.updatedAt)
      const candidates = [...store.scanConvs('updatedAt', undefined, [1, id, id])]
      assert.deepEqual(candidates, [current])
      assert.deepEqual(store.listConvs(), [current])
      current.tags.push('local edit')
      assert.deepEqual(store.getConv(id)?.tags, row.tags)
      assert.equal(store.getConv(1), undefined)
    } finally {
      release.resolve()
      await blocker
    }

    await close()
    const { store: restored } = await reopen()
    const { lastEntryId: _anchor, ...persisted } = store.getConv(id)!
    assert.deepEqual(restored.getConv(id), persisted)
    assert.ok(restored.isDeleted(1))
    const search = await restored.search('transcript', { ownedBy: 'helmx' })
    assert.deepEqual(search.hits.map((hit) => [hit.conversationId, hit.title, hit.ownedBy]), [[id, updated.title, 'helmx']])
  })

  it('publishes the root and membership together after SQLite commits', async t => {
    const { store, database, dir } = await openTestStore(t, 'helmx-root-commit-')
    store.indexFts(8, 1, 'original', 'body')
    await store.flushPublic()
    const member = { pluginId: 'test:teams', name: 'member', json: '{"group":"a"}' }
    const revision = store.conversationQueryRevision
    const beforeCommit = createBarrier(t)
    const begin = database.db.transaction.bind(database.db)
    database.db.transaction = callback => begin(async tx => {
      const result = await callback(tx)
      await beforeCommit.wait()
      return result
    })
    const root = conv(8)
    const settlements: boolean[] = []
    const flushed = store.registerConv(root, undefined, {
      membership: member, reserve: id => {
        assert.equal(id, 8)
        return ok => { settlements.push(ok) }
      },
    })
    root.tags.push('mutated')
    try {
      await Promise.race([beforeCommit.entered, flushed])
      assert.deepEqual(settlements, [])
      withRawDb(join(dir, 'state.sqlite'), db => {
        assert.equal(db.prepare('SELECT title FROM helmx_conversation_fts WHERE conversation_id = 8').get()?.title, 'original')
      }, true)
      assert.equal(store.getConv(8), undefined)
      assert.deepEqual(store.listConvs(), [])
      assert.deepEqual([...store.scanConvs('updatedAt')], [])
      assert.equal(store.conversationQueryRevision, revision)
      assert.equal(store.getPluginSessionDoc(member.pluginId, member.name, 8), undefined)
      assert.deepEqual(store.listPluginSessionDocConversations(member.pluginId, member.name), [])
    } finally {
      beforeCommit.release()
      await flushed
    }
    assert.deepEqual(settlements, [true])
    assert.deepEqual(store.getConv(8)?.tags, ['a'])
    assert.deepEqual([...store.scanConvs('updatedAt')].map(row => row.id), [8])
    assert.equal(store.conversationQueryRevision, revision + 1)
    assert.equal(store.getPluginSessionDoc(member.pluginId, member.name, 8), member.json)
    assert.deepEqual(store.listPluginSessionDocConversations(member.pluginId, member.name), [8])
    assert.equal((await store.search(root.title)).hits[0]?.conversationId, 8)
  })

  it('rolls back the root and its initial membership if binding the creation receipt fails', async t => {
    const { store, database, close, reopen } = await openTestStore(t, 'helmx-root-rollback-', { onError: () => {} })
    await database.db.run("INSERT INTO helmx_conversation_requests(request_key, fingerprint, input_id) VALUES ('r', 'f', 'i')")
    store.indexFts(8, 1, 'original', 'body')
    await store.flushPublic()
    const revision = store.conversationQueryRevision
    failNextWrite(database, 'UPDATE helmx_conversation_requests SET conversation_id')
    const settlements: boolean[] = []
    await assertRejectsCode(() => store.registerConv(conv(8), 'r', {
      membership: { pluginId: 'test:teams', name: 'member', json: '{"group":"a"}' },
      reserve: () => ok => { settlements.push(ok) },
    }), 'store_flush_failed', 500)
    assert.deepEqual(settlements, [false])
    assert.equal(store.getConv(8), undefined)
    assert.deepEqual([...store.scanConvs('id')], [])
    assert.equal(store.conversationQueryRevision, revision)
    assert.equal(store.getPluginSessionDoc('test:teams', 'member', 8), undefined)
    assert.deepEqual(store.listPluginSessionDocConversations('test:teams', 'member'), [])
    await close()
    const restored = await reopen()
    assert.equal((await restored.store.search('original')).hits[0]?.title, 'original')
    assert.equal(restored.store.getConv(8), undefined)
    assert.equal(restored.store.getPluginSessionDoc('test:teams', 'member', 8), undefined)
    assert.ok(await restored.database.db.get("SELECT 1 FROM helmx_conversation_requests WHERE request_key = 'r' AND conversation_id IS NULL"))
  })

  it('rolls back the whole deletion when the final session document purge fails', async (t) => {
    const { store, database, close, reopen } = await openTestStore(t, 'helmx-delete-rollback-', { onError: () => {} })
    store.upsertConv(conv(1))
    store.putAsk({ id: 'pending', conversationId: 1, specJson: askJson('pending', 1), status: 'pending', createdAt: 1 })
    store.putPluginSessionDoc('p', 'private', 1, '{"n":1}')
    store.indexFts(1, 1, 'title', 'visible')
    await store.flushPublic()
    failNextWrite(database, 'DELETE FROM helmx_plugin_session_docs')
    store.deleteConv(1)
    await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed', 500)
    assert.equal(store.getConv(1), undefined)
    assert.equal(store.scanConvs('id').next().done, true)
    assert.ok(store.isDeleted(1))
    await close()
    const { store: restored } = await reopen()
    assert.ok(restored.getConv(1) && !restored.isDeleted(1))
    assert.equal(restored.countAsksByConversation(1, 'pending'), 1)
    assert.equal(restored.getPluginSessionDoc('p', 'private', 1), '{"n":1}')
    assert.equal((await restored.search('visible')).hits.length, 1)
  })

  it('SQL fault latch, atomic title+FTS rollback, FTS rebuild rollback, and invalid DB/write shape rejections', async (t) => {
    // 1. Fail-closed flush latch
    {
      const { store, database } = await openTestStore(t, 'helmx-store-fail-')
      failNextWrite(database, 'INSERT INTO helmx_conversations')
      store.upsertConv(conv(8))
      await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed')
      assert.throws(() => store.upsertConv(conv(9)), isHelmxError('store_flush_failed'))
      assert.throws(() => store.putPluginDoc('p', 'k', '{}'), HelmxError)
      assert.ok((await store.close()) !== undefined)
    }
    // 2. Atomic title+FTS rollback & rebuildFts rollback
    {
      const { store, database, close, reopen } = await openTestStore(t, 'helmx-store-tx-')
      store.upsertConv(conv(50, { title: 'original-title' }))
      store.indexFts(50, 1, 'original-title', 'atomic body')
      await store.flushPublic()
      failNextWrite(database, 'DELETE FROM helmx_conversation_fts')
      await assert.rejects(() => store.rebuildFts(async () => {}), /injected/)
      assert.equal((await store.search('atomic')).hits.length, 1)

      failNextWrite(database, 'UPDATE helmx_conversation_fts')
      store.upsertConv(conv(50, { title: 'broken-title', updatedAt: 2000 }))
      store.setConvOwnership(50, 'helmx')
      await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed')
      assert.equal(store.getConv(50)?.title, 'broken-title')
      assert.equal(store.scanConvs('updatedAt').next().value?.ownedBy, 'helmx')
      await assertRejectsCode(() => store.search('atomic'), 'store_flush_failed')
      await close()
      const r = await reopen()
      assert.equal(r.store.getConv(50)?.title, 'original-title')
      assert.equal(r.store.getConv(50)?.ownedBy, 'human')
      assert.equal((await r.store.search('original-title')).hits.length, 1)
      assert.equal((await r.store.search('broken-title')).hits.length, 0)
    }
    // 3. Corrupted DB row shapes fail load with store_data_corrupted
    const askRow = (spec: string, status = 'pending', extraCols = '', extraVals = '') =>
      `INSERT INTO helmx_asks (id, conversation_id, spec, status${extraCols}, created_at) VALUES ('a1', 1, '${spec}', '${status}'${extraVals}, 1)`
    const corruptSqls = [
      "INSERT INTO helmx_conversations (id, title, profile_id, tags, cwd, created_at, touched_at, updated_at) VALUES (1, 't', 'assistant', 'null', '/tmp', 1, 1, 1)",
      "INSERT INTO helmx_conversations (id, title, profile_id, tags, cwd, created_at, touched_at, updated_at) VALUES (1, 't', 'assistant', '[123]', '/tmp', 1, 1, 1)",
      "INSERT INTO helmx_conversations (id, title, profile_id, tags, owned_by, cwd, created_at, touched_at, updated_at) VALUES (1, 't', 'assistant', '[]', 'rogue', '/tmp', 1, 1, 1)",
      "INSERT INTO helmx_conversations (id, cwd, created_at, touched_at, updated_at) VALUES (1, '/project', 1, 1, 'invalid-time')",
      askRow(askJson('a1', 1), 'bogus'), askRow('null'), askRow('{}'), askRow(askJson('other', 1)),
      askRow(askJson('a1', 1, { inputSchema: 'bad' })),
      askRow(askJson('a1', 1, { inputSchema: { type: 'bogus' } })),
      askRow(askJson('a1', 1, { status: 'answered' }), 'answered', ', result', ", '[]'"),
      askRow(askJson('a1', 1, { status: 'answered' }), 'answered', ', result', `, '{"x":42}'`),
      askRow(askJson('a1', 1, { expectedStateSeq: 5 }), 'pending', ', expected_state_seq', ', 4'),
      askRow(askJson('a1', 1), 'pending', ', expected_state_seq', ', 5'),
      askRow(JSON.stringify({ id: 'a1', title: 't', status: 'pending', createdAt: 1, fields: [] })),
      askRow(askJson('a1', 2)),
      askRow(JSON.stringify({ id: 'a1', conversationId: 1, title: 't', status: 'pending', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {} })),
      askRow(askJson('a1', 1, { expectedStateSeq: 5 }), 'pending', ', expected_state_seq', ', NULL'),
    ]
    for (const sql of corruptSqls) {
      const base = useTempDir(t, 'helmx-corrupt-shape-')
      const db = await openHelmxDatabase(base); await db.db.run(sql); await db.close()
      const db2 = await openHelmxDatabase(base)
      try { await assertRejectsCode(() => new HelmxStore(db2).load(), 'store_data_corrupted') } finally { await db2.close() }
    }
    // Write boundary rejections
    const { store } = await openTestStore(t, 'helmx-write-guard-')
    assert.throws(() => store.upsertConv(conv(99, { tags: [123 as never] })), isHelmxError('validation_error'))
    assert.throws(() => store.upsertConv(conv(99, { lastEntryId: -1 })), isHelmxError('validation_error'))
    assert.equal(store.getConv(99), undefined)
    for (const bad of [
      { id: 'b1', conversationId: 1, specJson: 'null', status: 'pending' as const, createdAt: 1 },
      { id: 'b2', conversationId: 1, specJson: askJson('b2', 1, { status: 'answered' }), status: 'answered' as const, resultJson: '{"x":123}', createdAt: 1 },
      { id: 'b3', conversationId: 1, specJson: askJson('b3', 2), status: 'pending' as const, createdAt: 1 },
      { id: 'b4', conversationId: 1, specJson: JSON.stringify({ id: 'b4', conversationId: 1, title: 't', status: 'pending', inputSchema: { type: 'object', additionalProperties: false }, initialValues: {} }), status: 'pending' as const, createdAt: 1 },
    ]) {
      assert.throws(() => store.putAsk(bad), isHelmxError('store_data_corrupted'))
      assert.equal(store.getAsk(bad.id), undefined)
    }
  })

  it('FTS trigram/short/mixed/phrase/injection, ranking/window/XSS, metadata filters, and validation', async (t) => {
    const { store, database } = await openTestStore(t, 'helmx-store-fts-all-')
    // Dedup + title refresh
    store.upsertConv(conv(50, { title: 'old-title' }))
    for (let i = 0; i < 3; i++) store.indexFts(50, 1, 'old-title', 'hello world alpha')
    store.indexFts(50, 2, 'old-title', 'beta gamma')
    assert.equal((await store.search('hello')).hits.length, 1)
    store.upsertConv(conv(50, { title: 'new-title', updatedAt: 2000 })); await store.flushPublic()
    const tRows = await database.db.all<{ title: string }>('SELECT title FROM helmx_conversation_fts WHERE conversation_id = 50')
    assert.equal(tRows.length, 2); assert.ok(tRows.every((r) => r.title === 'new-title'))

    // Chinese trigram, <3-char short, mixed AND, cross-col AND, punctuation/injection, phrases, NUL, 15 terms, long URL
    const index = (id: number, title: string, bodies: readonly string[]) => {
      store.upsertConv(conv(id, { title }))
      bodies.forEach((body, i) => store.indexFts(id, i + 1, title, body))
    }
    index(1, '数据库架构设计', ['我们使用 SQLite WAL 模式与数据库连接池配置来优化查询。', '登录接口在数据库连接异常时会触发重试。'])
    index(2, '前端排障记录', ['登录页面偶发白屏，排查缓存刷新与路由焦点。'])
    index(3, 'AI 鉴权笔记', ['确认 API 令牌走 SecretStash，不落库。'])
    index(4, 'Special Punctuation', ['Check foo_bar 100% "quoted" a*b [REDACTED] and NOT OR title:foo literally.'])
    for (const [q, terms, count] of [
      ['连接池', ['连接池'], 1], ['登录', ['登录'], 2], ['白', ['白'], 1], ['数据库 登录', ['数据库', '登录'], 1],
      ['数据库 绝无', [], 0], ['连接池 白屏', [], 0], ['架构 重试', ['重试'], 1],
    ] as const) {
      const { hits } = await store.search(q)
      assert.equal(hits.length, count, q)
      for (const hit of hits) assertValidHighlights(hit, terms)
    }
    const aiHit = (await store.search('ai')).hits[0]!
    assert.equal(aiHit.conversationId, 3); assert.equal(aiHit.entryId, undefined); assert.deepEqual(aiHit.highlights, [])
    for (const q of ['foo_bar', '100%', 'a*b', '[REDACTED]', 'NOT', 'title:foo', '"quoted', 'foo_bar\u0000100%']) {
      const { hits } = await store.search(q)
      assert.equal(hits.length, 1); assert.equal(hits[0]!.conversationId, 4)
    }
    assert.deepEqual(await store.search('   \u0000  '), { hits: [], hasMore: false })

    index(6, 'Phrase Search', ['Configure rate limit backoff for upstream gateway', 'Rate of requests exceeds the configured limit'])
    assert.equal((await store.search('"rate limit"')).hits[0]!.entryId, 1)
    assertValidHighlights((await store.search('"rate limit" gateway')).hits[0]!, ['rate limit', 'gateway'])

    const fifteen = Array.from({ length: 15 }, (_, i) => `tok${String(i).padStart(2, '0')}`)
    index(5, 'Multi', [fifteen.join(' '), fifteen.slice(0, 14).join(' ')])
    assert.equal((await store.search(fifteen.join(' '))).hits.length, 1)
    await assertRejectsCode(() => store.search(Array.from({ length: MAX_SEARCH_TERMS + 1 }, (_, i) => `t${i}`).join(' ')), 'validation_error', 400)
    await assertRejectsCode(() => store.search('a'.repeat(MAX_SEARCH_QUERY_CHARS + 1)), 'validation_error', 400)

    const longTok = `https://example.invalid/${'segment-'.repeat(35)}end`
    store.indexFts(6, 101, 'Phrase Search', `prefix ${'context '.repeat(30)}${longTok} trailing`)
    assertValidHighlights((await store.search(longTok)).hits[0]!, [longTok])

    // Ranking, per-conv cap, title-only collapse, XSS, long-text windowing & surrogate safety
    index(10, 'Kubernetes Deployment Guide', Array.from({ length: 5 }, (_, i) => `Kubernetes cluster step ${i + 1} kubernetes rollout.`))
    index(11, 'Misc Notes', ['Mentioned kubernetes once.'])
    index(12, 'Cluster Ops', ['Upgrading kubernetes control plane.'])
    const kHits = (await store.search('kubernetes')).hits
    assert.equal(kHits.filter((h) => h.conversationId === 10).length, 2); assert.equal(kHits.length, 4); assert.equal(kHits[0]!.conversationId, 10)
    for (const h of kHits) { assert.ok(!h.snippet.includes('kubernetes...')); assertValidHighlights(h, ['kubernetes']) }
    assert.equal(new Set((await store.search('kubernetes', { limit: 10, maxPerConversation: 1 })).hits.map((h) => h.conversationId)).size, 3)

    store.upsertConv(conv(13, { title: '专属架构专题' }))
    for (const [eid, txt] of [[1, 'ok'], [2, '收到'], [4, `${'无关填充 '.repeat(40)} 这里详细记录了专属架构专题的落地细节。${'补充 '.repeat(40)}`]] as const) {
      store.indexFts(13, eid, '专属架构专题', txt)
    }
    index(14, '专属架构专题纯标题', ['纯闲聊一', '纯闲聊二'])
    const tvb = (await store.search('专属架构专题')).hits
    assert.equal(tvb.find((h) => h.conversationId === 13)!.entryId, 4)
    assert.equal(tvb.find((h) => h.conversationId === 14)!.entryId, undefined)

    store.upsertConv(conv(15, { title: '' }))
    store.indexFts(15, 1, '', 'Use <script>alert(1)</script> and <mark>安全词</mark> safely.')
    const xss = (await store.search('安全词')).hits[0]!
    assert.equal(xss.title, undefined); assert.equal(xss.snippet, 'Use <script>alert(1)</script> and <mark>安全词</mark> safely.')
    assertValidHighlights(xss, ['安全词'])

    const filler = '背景填充文字🚀用于测试窗口裁剪与代理对安全边界。'.repeat(12)
    const longBody = `${filler} 第一次提及数据库在这里。${filler} 核心诊断是数据库连接池与配置冲突导致超时，详见 ... 说明。 ${filler}`
    const built = buildSearchSnippet(longBody, ['数据库', '配置'])
    assert.ok(built.snippet.startsWith('...') && built.snippet.endsWith('...') && !hasUnpairedSurrogate(built.snippet))
    assertValidHighlights({ conversationId: 1, snippet: built.snippet, highlights: built.highlights }, ['数据库', '配置'])
    const ell = buildSearchSnippet(longBody, ['...'])
    assert.ok(ell.highlights.length >= 1 && ell.highlights.every((r) => r.start >= 3 && r.end <= ell.snippet.length - 3))

    // Metadata filtering & pagination & invalid options
    const f = await openTestStore(t, 'helmx-store-fts-filt-')
    f.store.upsertConv(conv(1, { title: '部署规划', profileId: 'assistant', ownedBy: 'human', tags: ['prod', 'release'], updatedAt: 1000 }))
    f.store.upsertConv(conv(2, { title: '部署子任务', profileId: 'assistant', ownedBy: 'helmx', parentConversationId: 1, tags: ['ci'], updatedAt: 2000 }))
    f.store.upsertConv(conv(3, { title: '运维部署', profileId: 'ops', ownedBy: 'helmx', tags: ['prod'], updatedAt: 3000 }))
    f.store.upsertConv(conv(4, { title: '人工运维', profileId: 'ops', ownedBy: 'human', parentConversationId: 3, tags: ['incident'], updatedAt: 4000 }))
    for (const [id, title, body] of [[1, '部署规划', '部署 pipeline 优化'], [2, '部署子任务', '部署 pipeline 子代理'], [3, '运维部署', '部署 pipeline 巡检'], [4, '人工运维', '部署 pipeline 排查'], [99, '独立索引', '部署 pipeline 孤立']] as const) {
      f.store.indexFts(id, 1, title, body)
    }
    const idsOf = (hits: SearchHit[]) => hits.map((h) => h.conversationId).sort((a, b) => a - b)
    for (const [options, expected] of [
      [{}, [1, 2, 3, 4, 99]],
      [{ conversationIds: [1, 2, 4], ownedBy: 'human' }, [1, 4]],
      [{ conversationIds: [2, 3, 4, 99], profileId: 'ops', ownedBy: 'helmx', topLevelOnly: true, tag: 'prod', updatedAfter: 3000, updatedBefore: 3000 }, [3]],
      [{ conversationIds: [1, 2, 4], tag: 'prod', updatedAfter: 2000 }, []],
      [{ profileId: 'ops' }, [3, 4]], [{ topLevelOnly: true }, [1, 3]],
      [{ ownedBy: 'human' }, [1, 4]], [{ ownedBy: 'helmx' }, [2, 3]],
      [{ tag: 'prod' }, [1, 3]], [{ updatedAfter: 2000, updatedBefore: 3000 }, [2, 3]],
    ] satisfies [ConversationSearchOptions, number[]][]) {
      for (const q of ['pipeline', '部署', 'pipeline 部署']) {
        assert.deepEqual(idsOf((await f.store.search(q, options)).hits), expected, JSON.stringify({ q, options }))
      }
    }
    const pages = await Promise.all([0, 2, 4].map(offset => f.store.search('pipeline', { limit: 2, offset })))
    assert.deepEqual(pages.map(p => [p.hits.length, p.hasMore]), [[2, true], [2, true], [1, false]])
    assert.deepEqual(idsOf(pages.flatMap(p => p.hits)), [1, 2, 3, 4, 99])
    f.store.setConvOwnership(1, 'helmx')
    assert.deepEqual(idsOf((await f.store.search('pipeline', { ownedBy: 'helmx', topLevelOnly: true })).hits), [1, 3])
    for (const bad of [
      { profileId: '' }, { profileId: '   ' }, { ownedBy: 'bot' }, { topLevelOnly: 'yes' }, { tag: '' },
      { updatedAfter: -1 }, { updatedBefore: -1 }, { updatedAfter: 2000, updatedBefore: 1000 },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: 101 },
      { offset: -1 }, { offset: 1.5 }, { offset: 10_001 },
      { maxPerConversation: 0 }, { maxPerConversation: -1 }, { maxPerConversation: 1.5 }, { maxPerConversation: 21 },
    ]) {
      await assertRejectsCode(() => f.store.search('pipeline', bad as never), 'validation_error', 400)
      await assertRejectsCode(() => f.store.search('   ', bad as never), 'validation_error', 400)
    }
  })

  it('FTS DDL recreate, derived index recreation, rebuildFts concurrency/serialization, point ops, seq coalescing, timing, and mirror queue/ask-repo', async (t) => {
    // 1. Missing table recreate + crash-safe pending flag + derived index recreation + tamper string rejection
    {
      const { dir, store, close, reopen } = await openTestStore(t, 'helmx-store-fts-ddl-')
      assert.equal(store.needsFtsRebuild, false)
      store.upsertConv(conv(1, { title: '旧会话' })); store.indexFts(1, 1, '旧会话', '数据库连接池')
      await close()

      const dbPath = join(dir, 'state.sqlite')
      withRawDb(dbPath, (db) => db.exec(`DROP TABLE helmx_conversation_fts; DELETE FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}';`))
      const rec = await reopen(); assert.equal(rec.store.needsFtsRebuild, true)
      assert.match((await rec.database.db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='helmx_conversation_fts'"))?.sql ?? '', /tokenize\s*=\s*['"]?trigram/i)
      await rec.close()

      const retry = await reopen(); assert.equal(retry.store.needsFtsRebuild, true)
      await retry.store.rebuildFts(async (idx) => { idx(1, 1, '旧会话', '数据库连接池') })
      assert.equal(retry.store.needsFtsRebuild, false)
      assert.equal((await retry.database.db.get<{ value: number }>('SELECT value FROM helmx_seq WHERE key = ?', FTS_SCHEMA_VERSION_KEY))?.value, FTS_SCHEMA_VERSION)
      await retry.close()

      // Simulate v3 legacy schema -> INTEGER upgrade + tamper string detection
      withRawDb(dbPath, (db) => db.exec(`
        DROP TABLE helmx_fts_map; DROP TABLE helmx_conversation_fts;
        CREATE TABLE helmx_fts_map (conversation_id INTEGER NOT NULL, entry_id TEXT NOT NULL, fts_rowid INTEGER NOT NULL UNIQUE, PRIMARY KEY (conversation_id, entry_id));
        CREATE VIRTUAL TABLE helmx_conversation_fts USING fts5(conversation_id UNINDEXED, entry_id UNINDEXED, title, body, tokenize='trigram');
        INSERT INTO helmx_conversation_fts (rowid, conversation_id, entry_id, title, body) VALUES (1, 1, 'input:req-legacy', 'Legacy', 'legacy payload');
        INSERT INTO helmx_fts_map (conversation_id, entry_id, fts_rowid) VALUES (1, 'input:req-legacy', 1);
        INSERT INTO helmx_seq (key, value) VALUES ('${FTS_SCHEMA_VERSION_KEY}', 3) ON CONFLICT(key) DO UPDATE SET value = 3;
      `))
      const up = await reopen(); assert.equal(up.store.needsFtsRebuild, true)
      const col = (await up.database.db.all<{ name: string; type: string; notnull: number }>("PRAGMA table_info('helmx_fts_map')")).find((c) => c.name === 'entry_id')
      assert.equal(col?.type.toUpperCase(), 'INTEGER'); assert.equal(col?.notnull, 1)
      assert.equal((await up.store.search('legacy')).hits.length, 0)
      await up.store.rebuildFts(async (idx) => { idx(1, 10, 'Legacy', 'rebuilt integer payload') })
      assert.equal((await up.store.search('rebuilt integer')).hits[0]?.entryId, 10)
      await up.close()

      withRawDb(dbPath, (db) => db.prepare('INSERT INTO helmx_conversation_fts (conversation_id, entry_id, title, body) VALUES (1, ?, ?, ?)').run('entry:corrupt', 'L', 'corrupt string marker'))
      const checked = await reopen()
      await assertRejectsCode(() => checked.store.search('corrupt string marker'), 'fts_corrupt', 500)
    }

    // 2. rebuildFts concurrent write/rename/delete/rewind preservation + serialization
    {
      const { store } = await openTestStore(t, 'helmx-store-fts-race-')
      for (const [id, title] of [[20, 't20'], [21, 'old-21'], [22, 'del-22'], [23, 'rw-23']] as const) store.upsertConv(conv(id, { title }))
      await store.flushPublic()
      const entered = deferred(); const release = deferred()
      const r1 = store.rebuildFts(async (idx) => {
        idx(21, 1, 'old-21', 'alpha history'); idx(22, 1, 'del-22', 'ghostconv vanish')
        idx(23, 1, 'rw-23', 'rewoundentry vanish'); idx(23, 2, 'rw-23', 'keptentry survives')
        entered.resolve(); await release.promise
      })
      await entered.promise
      store.indexFts(20, 99, 't20', 'concurrent live 中文增量')
      store.upsertConv(conv(21, { title: 'renamed-during-rebuild', updatedAt: 5000 }))
      store.deleteConv(22); store.removeFtsEntries(23, [1])
      release.resolve(); await r1
      assert.equal((await store.search('中文增量')).hits[0]?.entryId, 99)
      assert.equal((await store.search('alpha')).hits[0]?.title, 'renamed-during-rebuild')
      assert.equal((await store.search('ghostconv')).hits.length, 0); assert.equal((await store.search('rewoundentry')).hits.length, 0)
      assert.equal((await store.search('keptentry')).hits.length, 1)

      const order: string[] = []; const g1 = deferred(); const e1 = deferred()
      const p1 = store.rebuildFts(async (idx) => { order.push('r1-start'); idx(20, 99, 't20', 'firstpass'); e1.resolve(); await g1.promise; order.push('r1-end') })
      await e1.promise
      const p2 = store.rebuildFts(async (idx) => { order.push('r2-start'); idx(20, 99, 't20', 'secondpass'); order.push('r2-end') })
      g1.resolve(); await Promise.all([p1, p2])
      assert.deepEqual(order, ['r1-start', 'r1-end', 'r2-start', 'r2-end'])
      assert.equal((await store.search('secondpass')).hits.length, 1); assert.equal((await store.search('firstpass')).hits.length, 0)
    }

    // 3. FTS point ops, bad entryId validation, setEventSeq coalescing, timing + earliestPendingAskCreatedAt
    {
      assert.equal(FTS_SCHEMA_VERSION, 5)
      const { store, database, close, reopen } = await openTestStore(t, 'helmx-store-fts-')
      store.upsertConv(conv(77, { title: 'Alpha Project', runDurationMs: 12_345, runStartedAt: 9_876_543 }))
      store.upsertConv(conv(78, { runDurationMs: 0 }))
      store.indexFts(77, 1, 'Alpha Project', 'first bravo needle'); store.indexFts(77, 42, 'Alpha Project', 'second delta')
      store.upsertConv(conv(77, { title: 'Omega Project', runDurationMs: 12_345, runStartedAt: 9_876_543 }))
      assert.equal((await store.search('Alpha needle')).hits.length, 0); assert.equal((await store.search('Omega needle')).hits.length, 1)
      store.removeFtsEntries(77, [42]); assert.equal((await store.search('delta')).hits.length, 0)
      for (const bad of [0, -1, 1.5, 'entry:1' as never]) {
        assert.throws(() => store.indexFts(77, bad, 'O', 'x'), isHelmxError('validation_error', 400))
        assert.throws(() => store.removeFtsEntries(77, [bad]), isHelmxError('validation_error', 400))
      }

      let seqWrites = 0
      const realDb = database.db
      const origRun = realDb.run.bind(database.db)
      realDb.run = (sql, ...p) => { if (sql.includes('INSERT INTO helmx_seq')) seqWrites++; return origRun(sql, ...p) }
      for (let s = 1; s <= 50; s++) store.setEventSeq(s)
      await store.flushPublic()
      assert.ok(seqWrites >= 1 && seqWrites <= 2)

      assert.equal(store.earliestPendingAskCreatedAt(77), undefined)
      for (const [id, cid, status, at, settledAt] of [['a-other', 78, 'pending', 100, undefined], ['a-set', 77, 'answered', 150, 160], ['a-late', 77, 'pending', 500, undefined], ['a-early', 77, 'pending', 300, undefined]] as const) {
        store.putAsk({ id, conversationId: cid, specJson: askJson(id, cid, { status }), status, resultJson: status === 'answered' ? '{"answers":{}}' : undefined, createdAt: at, ...(settledAt !== undefined ? { settledAt } : {}) })
      }
      assert.equal(store.earliestPendingAskCreatedAt(77), 300)
      const blk = summaryOf({ meta: store.getConv(77)!, status: 'blocked', pendingAskCount: 2, doing: 't', lastEntryId: 0, pendingAskSince: 300 })
      assert.equal(blk.runDurationMs, 12_345); assert.equal(blk.runStartedAt, 9_876_543); assert.equal(blk.pendingAskSince, 300)
      assert.equal('pendingAskSince' in summaryOf({ meta: store.getConv(77)!, status: 'working', pendingAskCount: 0, pendingAskSince: 300 }), false)
      store.putAsk({ id: 'a-early', conversationId: 77, specJson: askJson('a-early', 77, { status: 'answered' }), status: 'answered', resultJson: '{"answers":{}}', createdAt: 300, settledAt: 600 })
      await close()

      const r = await reopen()
      assert.equal(r.store.getConv(77)?.runDurationMs, 12_345); assert.equal(r.store.getConv(77)?.runStartedAt, 9_876_543)
      assert.equal(r.store.earliestPendingAskCreatedAt(77), 500)
      r.store.upsertConv({ ...r.store.getConv(77)!, runStartedAt: undefined }); await r.close()
      const r2 = await reopen()
      assert.equal('runStartedAt' in summaryOf({ meta: r2.store.getConv(77)!, status: 'idle', pendingAskCount: 0 }), false)
      r2.store.putPluginSessionDoc('builtin:workflow', 'runs', 77, '{"ok":true}')
      r2.store.deleteConv(77)
      assert.equal(r2.store.listAsksByConversation(77).length, 0); assert.equal(r2.store.getPluginSessionDoc('builtin:workflow', 'runs', 77), undefined)
      assert.equal((await r2.store.search('Omega')).hits.length, 0)
    }

    // 4. SqliteMirrorQueue FIFO/fail-closed/drain + ask-repo validators
    {
      const db = await openHelmxDatabase(useTempDir(t, 'helmx-store-queue-'))
      t.onTestFinished(() => db.close().catch(() => {}))
      const order: string[] = []; let reported = 0
      const q = new SqliteMirrorQueue(db.db, { onError: () => { reported++; throw new Error('sink threw') } })
      const gate = deferred(); const boom = new Error('write boom')
      q.enqueue(async () => { await gate.promise; order.push('first') })
      q.enqueue(async () => { order.push('second') })
      q.enqueue(async () => { throw boom })
      gate.resolve()
      await assertRejectsCode(() => q.flushPublic(), 'store_flush_failed')
      assert.deepEqual(order, ['first', 'second']); assert.equal(reported, 1); assert.equal(q.error, boom)
      assert.throws(() => q.enqueue(async () => {}), isHelmxError('store_flush_failed'))
      assert.equal(await q.close(), boom); assert.throws(() => q.assertWritable(), isHelmxError('store_closed'))

      const closing = new SqliteMirrorQueue(db.db)
      const closeGate = deferred()
      closing.enqueue(async () => { await closeGate.promise; order.push('drained') })
      const closed = closing.close()
      assert.throws(() => closing.enqueue(async () => {}), isHelmxError('store_closed'))
      closeGate.resolve()
      await closed
      assert.equal(order.at(-1), 'drained')

      assert.equal(parseStoredAskSpec('spec', askJson('a1', 1, { title: 'Approve' }), { id: 'a1', conversationId: 1, status: 'pending' }).id, 'a1')
      const loc = askJson('a2', 1, {
        title: { en: 'Approve', 'zh-CN': '审批' }, description: { en: 'D', 'zh-CN': '描' },
        decisions: [{ value: 'a', label: { en: 'A', 'zh-CN': '批' }, validateAnswers: true }],
      })
      assert.equal(parseStoredAskSpec('spec', loc, { id: 'a2', conversationId: 1, status: 'pending' }).id, 'a2')
      for (const [spec, meta] of [
        [askJson('a-bad', 1, { inputSchema: { type: 'object', properties: { x: { type: 'string', 'x-helmx': { thinkingLevelField: 'lvl' } } } } }), { id: 'a-bad', conversationId: 1, status: 'pending' as const }],
        [askJson('a3', 1, { title: { fr: 'Oui' } }), { id: 'a3', conversationId: 1, status: 'pending' as const }],
        ['{"id":"wrong"}', { id: 'a1', conversationId: 1, status: 'pending' as const }],
      ] as const) {
        assert.throws(() => parseStoredAskSpec('spec', spec, meta), isHelmxError('store_data_corrupted'))
      }
    }
  })
})
