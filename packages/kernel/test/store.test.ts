/**
 * HelmxStore durability tests: real temporary SQLite + real `NodeSqliteDatabase` adapter.
 * Covers flush failure fail-closed latch, close drain, Ask terminal state restart consistency,
 * FTS trigram/short/mixed/filter/ranking/rebuild/v3->v4 upgrade, atomic delete tombstone,
 * sequence monotonicity & coalescing, clone isolation, JSON/shape corruption checks, and SqliteMirrorQueue.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { HelmxError, type SearchHit } from '@helmx/protocol'
import {
  FTS_SCHEMA_VERSION,
  FTS_SCHEMA_VERSION_KEY,
  openHelmxDatabase,
  type HelmxDatabase,
} from '../src/runtime/sqlite.js'
import { HelmxStore, summaryOf, type ConvMeta } from '../src/runtime/store.js'
import { parseStoredAskResult, parseStoredAskSpec } from '../src/runtime/store/ask-repo.js'
import { SqliteMirrorQueue } from '../src/runtime/store/write-queue.js'
import { MAX_SEARCH_QUERY_CHARS, MAX_SEARCH_TERMS, buildSearchSnippet } from '../src/runtime/fts-search.js'
import { assertRejectsCode, deferred, useTempDir } from './helpers.js'
import { openStoreAt, openTestStore } from './helpers/runtime-fixture.js'

interface FaultHook {
  substr: string
  armed: boolean
  error: Error
}

function attachFaults(database: HelmxDatabase): { failNext(substr: string, error?: Error): void } {
  const realDb = database.db as unknown as Record<string, unknown> & { __faultHook?: FaultHook }
  if (!realDb.__faultHook) {
    realDb.__faultHook = { substr: '', armed: false, error: new Error('injected SQL failure') }
    const maybeFail = (sql: string) => {
      const h = realDb.__faultHook as FaultHook
      if (h.armed && sql.includes(h.substr)) {
        h.armed = false
        return Promise.reject(h.error)
      }
      return undefined
    }
    for (const prop of ['run', 'exec'] as const) {
      const orig = realDb[prop] as (sql: string, ...params: unknown[]) => Promise<unknown>
      realDb[prop] = (sql: string, ...params: unknown[]) => maybeFail(sql) ?? orig.call(realDb, sql, ...params)
    }
    const origTx = database.db.transaction.bind(database.db)
    realDb['transaction'] = <T>(cb: (tx: unknown) => Promise<T>): Promise<T> =>
      origTx((tx: unknown) =>
        cb(
          new Proxy(tx as object, {
            get(target, prop) {
              const value = Reflect.get(target, prop, target)
              if (prop === 'run' || prop === 'exec') {
                return (sql: string, ...params: unknown[]) =>
                  maybeFail(sql) ??
                  (value as (s: string, ...p: unknown[]) => Promise<unknown>).apply(target, [sql, ...params])
              }
              return typeof value === 'function' ? value.bind(target) : value
            },
          }),
        ),
      )
  }
  return {
    failNext(substr: string, error?: Error) {
      const h = realDb.__faultHook as FaultHook
      h.substr = substr
      h.armed = true
      if (error) h.error = error
    },
  }
}

function conv(id: number, overrides: Partial<ConvMeta> = {}): ConvMeta {
  return {
    id,
    title: `conv-${id}`,
    profileId: 'default',
    tags: ['a'],
    parentConversationId: undefined,
    nodeId: 'local',
    cwd: '/tmp',
    model: 'm',
    thinkingLevel: '',
    unread: false,
    pinned: false,
    stateChangeSeq: 1,
    completionSeq: 0,
    runDurationMs: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

function askSpecJson(
  id: string,
  conversationId: number,
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({ id, conversationId, title: 't', status: 'pending', createdAt: 1, fields: [], ...overrides })
}

const isCode = (code: string, status?: number) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && (status === undefined || err.status === status)

const parentToolId = 'call-tool-3001'

describe('HelmxStore durability layer (real SQLite)', () => {
  it('flushPublic awaits real drain: writes are immediately readable in a reopened store', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-drain-' })
    store.upsertConv(conv(7, { title: 'drain-me' }))
    store.putPluginDoc('p', 'k', '{"v":1}')
    await store.flushPublic()
    await database.close()
    const reopened = await reopen()
    assert.equal(reopened.store.getConv(7)?.title, 'drain-me')
    assert.equal(reopened.store.getPluginDoc('p', 'k'), '{"v":1}')
  })

  it('deleteGlobalPluginDocs: exact prefix purge (colon IDs and kernel keys untouched, no resurrection)', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-purge-doc-' })
    store.putPluginDoc('__global', 'foo:records', '{"n":1}')
    store.putPluginDoc('__global', 'foo:cfg', '{"n":2}')
    store.putPluginDoc('__global', 'foo:bar:records', '{"n":3}')
    store.putPluginDoc('__global', 'conversation-ownership', '{}')
    store.putPluginDoc('__global', 'other:records', '{"n":4}')
    await store.flushPublic()

    store.deleteGlobalPluginDocs('foo')
    await store.flushPublic()
    assert.equal(store.getPluginDoc('__global', 'foo:records'), undefined)
    assert.equal(store.getPluginDoc('__global', 'foo:cfg'), undefined)
    assert.equal(store.getPluginDoc('__global', 'foo:bar:records'), '{"n":3}')
    assert.equal(store.getPluginDoc('__global', 'conversation-ownership'), '{}')
    assert.equal(store.getPluginDoc('__global', 'other:records'), '{"n":4}')

    store.deleteGlobalPluginDocs('foo:bar')
    await store.flushPublic()
    assert.equal(store.getPluginDoc('__global', 'foo:bar:records'), undefined)
    assert.equal(store.getPluginDoc('__global', 'conversation-ownership'), '{}')
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getPluginDoc('__global', 'foo:records'), undefined)
    assert.equal(reopened.store.getPluginDoc('__global', 'foo:bar:records'), undefined)
    assert.equal(reopened.store.getPluginDoc('__global', 'other:records'), '{"n":4}')
  })

  it('deletePluginSessionDocs: deletes all session docs for plugin (others preserved, no resurrection)', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-purge-sess-' })
    store.putPluginSessionDoc('foo', 'runs', 1, '{"a":1}')
    store.putPluginSessionDoc('foo', 'runs', 2, '{"a":2}')
    store.putPluginDoc('__global', 'unused', '{}')
    store.putPluginSessionDoc('foo', 'notes', 1, '{"b":1}')
    store.putPluginSessionDoc('foobar', 'runs', 1, '{"c":1}')
    await store.flushPublic()

    store.deletePluginSessionDocs('foo')
    await store.flushPublic()
    assert.equal(store.getPluginSessionDoc('foo', 'runs', 1), undefined)
    assert.equal(store.getPluginSessionDoc('foo', 'runs', 2), undefined)
    assert.equal(store.getPluginSessionDoc('foo', 'notes', 1), undefined)
    assert.equal(store.getPluginSessionDoc('foobar', 'runs', 1), '{"c":1}')
    assert.deepEqual(store.listPluginSessionDocConversations('foo', 'runs'), [])
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getPluginSessionDoc('foo', 'runs', 1), undefined)
    assert.equal(reopened.store.getPluginSessionDoc('foobar', 'runs', 1), '{"c":1}')
  })

  it('SQL failure: flushPublic throws explicitly (never fakes success) and subsequent writes reject', async (t) => {
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-fail-' })
    attachFaults(database).failNext('INSERT INTO helmx_conversations')
    store.upsertConv(conv(8))
    await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed')
    assert.throws(() => store.upsertConv(conv(9)), isCode('store_flush_failed'))
    assert.throws(() => store.putPluginDoc('p', 'k', '{}'), HelmxError)
    assert.ok((await store.close()) !== undefined)
  })

  it('close awaits in-flight flush completion (tail chain drops no writes)', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-close-' })
    store.upsertConv(conv(10))
    store.indexFts(10, 1, 't', 'body text')
    await store.close()
    await database.close()
    const reopened = await reopen()
    assert.ok(reopened.store.getConv(10))
    assert.equal((await reopened.store.search('body')).hits.length, 1)
  })

  it('Ask terminal state restart consistency: settled status/spec/result never revert to pending', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-ask-' })
    store.putAsk({
      id: 'ask-1',
      conversationId: 3,
      specJson: askSpecJson('ask-1', 3),
      status: 'pending',
      createdAt: 100,
    })
    await store.flushPublic()

    const settledSpec = askSpecJson('ask-1', 3, { status: 'answered' })
    store.putAsk({
      id: 'ask-1',
      conversationId: 3,
      specJson: settledSpec,
      status: 'answered',
      resultJson: JSON.stringify({ name: 'v' }),
      createdAt: 100,
      settledAt: 200,
    })
    await store.flushPublic()
    await store.close()
    await database.close()

    const reopened = await reopen()
    const row = reopened.store.getAsk('ask-1')
    assert.ok(row)
    assert.equal(row.status, 'answered')
    assert.equal(row.specJson, settledSpec)
    assert.equal(row.resultJson, JSON.stringify({ name: 'v' }))
    assert.equal(row.settledAt, 200)
    assert.equal(reopened.store.listAsks('pending').filter((a) => a.id === 'ask-1').length, 0)
  })

  it('FTS: repeated indexing dedups to one row; title updates refresh rows; search pre-flushes', async (t) => {
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-fts-' })
    store.upsertConv(conv(5, { title: 'old-title' }))
    store.indexFts(5, 1, 'old-title', 'hello world alpha')
    store.indexFts(5, 1, 'old-title', 'hello world alpha')
    store.indexFts(5, 1, 'old-title', 'hello world alpha')
    store.indexFts(5, 2, 'old-title', 'beta gamma')

    let { hits } = await store.search('hello')
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.entryId, 1)

    store.upsertConv(conv(5, { title: 'new-title', updatedAt: 2000 }))
    await store.flushPublic()
    const titleRows = await database.db.all<{ title: string; entry_id: number }>(
      'SELECT title, entry_id FROM helmx_conversation_fts WHERE conversation_id = 5',
    )
    assert.equal(titleRows.length, 2)
    for (const r of titleRows) assert.equal(r.title, 'new-title')

    ;({ hits } = await store.search('beta'))
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.entryId, 2)
  })

  it('upsertConv title change updates main table and FTS atomically (FTS failure rolls back)', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-fts-tx-' })
    store.upsertConv(conv(50, { title: 'original-title' }))
    store.indexFts(50, 1, 'original-title', 'atomic title test body')
    await store.flushPublic()

    attachFaults(database).failNext('UPDATE helmx_conversation_fts')
    store.upsertConv(conv(50, { title: 'broken-new-title', updatedAt: 2000 }))
    await assertRejectsCode(() => store.flushPublic(), 'store_flush_failed')
    await store.close()
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getConv(50)?.title, 'original-title')
    assert.equal((await reopened.store.search('original-title')).hits.length, 1)
    assert.equal((await reopened.store.search('broken-new-title')).hits.length, 0)
  })

  it('FTS atomic rebuild: failure rolls back preserving previous index', async (t) => {
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-rebuild-' })
    store.indexFts(6, 1, 't', 'original content')
    await store.flushPublic()
    attachFaults(database).failNext('DELETE FROM helmx_conversation_fts')
    await assert.rejects(() => store.rebuildFts(async () => {}), /injected/)
    assert.equal((await store.search('original')).hits.length, 1)
  })

  it('delete conversation: atomic tombstone + row cleanup without resurrection on restart', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-del-' })
    store.upsertConv(conv(11, { title: 'to-delete' }))
    store.putAsk({
      id: 'ask-del',
      conversationId: 11,
      specJson: askSpecJson('ask-del', 11, { title: 'del' }),
      status: 'pending',
      createdAt: 50,
    })
    store.putArtifact({
      id: 'art-del',
      conversationId: 11,
      kind: 'upload',
      name: 'n',
      path: '/tmp/x',
      mimeType: 'text/plain',
      size: 1,
      createdAt: 50,
    })
    store.indexFts(11, 1, 'to-delete', 'findme deleted conv')
    await store.flushPublic()

    store.deleteConv(11)
    await store.flushPublic()
    assert.equal(store.getConv(11), undefined)
    assert.equal(store.listAsks().filter((a) => a.conversationId === 11).length, 0)
    assert.equal(store.listArtifacts(11).length, 0)
    assert.ok(store.isDeleted(11))
    await store.close()
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getConv(11), undefined)
    assert.ok(reopened.store.isDeleted(11))
    assert.equal(reopened.store.listAsks().filter((a) => a.conversationId === 11).length, 0)
    assert.equal((await reopened.store.search('findme')).hits.length, 0)
  })

  it('event sequence monotonicity: rejects negative/non-integer values and never regresses', async (t) => {
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-seq-' })
    store.setEventSeq(10)
    store.setEventSeq(9)
    assert.equal(store.eventSeqNow, 10)
    assert.throws(() => store.setEventSeq(-1), HelmxError)
    assert.throws(() => store.setEventSeq(1.5), HelmxError)
    await store.flushPublic()
    const row = await database.db.get<{ value: number }>("SELECT value FROM helmx_seq WHERE key = 'events'")
    assert.equal(row?.value, 10)
  })

  it('returned objects are cloned: external mutations do not corrupt mirror or queued SQL', async (t) => {
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-clone-' })
    store.upsertConv(conv(12, { tags: ['orig'] }))
    const got = store.getConv(12)
    assert.ok(got)
    got.tags.push('mutated')
    assert.deepEqual(store.getConv(12)?.tags, ['orig'])

    const mutated = conv(13, { tags: ['before'] })
    store.upsertConv(mutated)
    mutated.tags.push('after-mutation')
    await store.flushPublic()
    const row = await database.db.get<{ tags: string }>('SELECT tags FROM helmx_conversations WHERE id = 13')
    assert.deepEqual(JSON.parse(row!.tags), ['before'])
  })

  it('putPluginDoc rejects invalid JSON explicitly; load fails explicitly on corrupted JSON', async (t) => {
    const { dir, store, database } = await openTestStore(t, { prefix: 'helmx-store-json-' })
    assert.throws(() => store.putPluginDoc('p', 'bad', '{not-json'), HelmxError)
    await store.flushPublic()
    await store.close()
    await database.close()

    const db2 = await openHelmxDatabase(dir)
    await db2.db.run("INSERT INTO helmx_plugin_docs (plugin_id, name, value, updated_at) VALUES ('x', 'y', '{broken', 0)")
    await db2.close()

    const db3 = await openHelmxDatabase(dir)
    t.onTestFinished(() => db3.close().catch(() => {}))
    await assertRejectsCode(() => new HelmxStore(db3).load(), 'store_data_corrupted')
  })

  it('load fails explicitly with store_data_corrupted on invalid shapes; write boundaries reject them', async (t) => {
    const askRow = (spec: string, status = 'pending', extraCols = '', extraVals = '') =>
      `INSERT INTO helmx_asks (id, conversation_id, spec, status${extraCols}, created_at) ` +
      `VALUES ('a1', 1, '${spec}', '${status}'${extraVals}, 1)`
    const cases: Array<[string, string]> = [
      [
        'conversations.tags = null',
        'INSERT INTO helmx_conversations (id, title, profile_id, tags, cwd, created_at, updated_at)' +
          " VALUES (1, 't', 'assistant', 'null', '/tmp', 1, 1)",
      ],
      [
        'conversations.tags = [123]',
        'INSERT INTO helmx_conversations (id, title, profile_id, tags, cwd, created_at, updated_at)' +
          " VALUES (1, 't', 'assistant', '[123]', '/tmp', 1, 1)",
      ],
      [
        'conversations.owned_by = rogue',
        'INSERT INTO helmx_conversations (id, title, profile_id, tags, owned_by, cwd, created_at, updated_at)' +
          " VALUES (1, 't', 'assistant', '[]', 'rogue', '/tmp', 1, 1)",
      ],
      ['asks.status = invalid', askRow(askSpecJson('a1', 1), 'bogus')],
      ['asks.spec = null', askRow('null')],
      ['asks.spec = empty object', askRow('{}')],
      ['asks.spec = mismatched id', askRow(askSpecJson('other', 1))],
      ['asks.spec = non-array fields', askRow(askSpecJson('a1', 1, { fields: 'bad' }))],
      [
        'asks.spec = invalid field type',
        askRow(askSpecJson('a1', 1, { fields: [{ name: 'x', label: 'X', type: 'bogus' }] })),
      ],
      ['asks.result = array', askRow(askSpecJson('a1', 1, { status: 'answered' }), 'answered', ', result', ", '[]'")],
      [
        'asks.result = non-string value',
        askRow(askSpecJson('a1', 1, { status: 'answered' }), 'answered', ', result', `, '{"x":42}'`),
      ],
      [
        'asks.expected_state_seq below spec.expectedStateSeq',
        askRow(askSpecJson('a1', 1, { expectedStateSeq: 5 }), 'pending', ', expected_state_seq', ', 4'),
      ],
      [
        'asks.expected_state_seq present without spec.expectedStateSeq',
        askRow(askSpecJson('a1', 1), 'pending', ', expected_state_seq', ', 5'),
      ],
      [
        'asks.spec missing conversationId',
        askRow(JSON.stringify({ id: 'a1', title: 't', status: 'pending', createdAt: 1, fields: [] })),
      ],
      ['asks.spec conversationId mismatches row', askRow(askSpecJson('a1', 2))],
      [
        'asks.spec missing createdAt',
        askRow(JSON.stringify({ id: 'a1', conversationId: 1, title: 't', status: 'pending', fields: [] })),
      ],
      [
        'asks.spec.expectedStateSeq missing from column',
        askRow(askSpecJson('a1', 1, { expectedStateSeq: 5 }), 'pending', ', expected_state_seq', ', NULL'),
      ],
    ]

    for (const [name, sql] of cases) {
      const base = useTempDir(t, 'helmx-corrupt-shape-')
      const db = await openHelmxDatabase(base)
      await db.db.run(sql)
      await db.close()
      const reopenedDb = await openHelmxDatabase(base)
      try {
        await assertRejectsCode(() => new HelmxStore(reopenedDb).load(), 'store_data_corrupted')
      } finally {
        await reopenedDb.close()
      }
      assert.ok(name.length > 0)
    }

    const { store } = await openTestStore(t, { prefix: 'helmx-write-guard-' })
    assert.throws(() => store.upsertConv(conv(99, { tags: [123 as never] })), isCode('validation_error'))
    assert.equal(store.getConv(99), undefined)

    const badAsks = [
      { id: 'bad-ask', conversationId: 1, specJson: 'null', status: 'pending' as const, createdAt: 1 },
      {
        id: 'bad-res',
        conversationId: 1,
        specJson: askSpecJson('bad-res', 1, { status: 'answered' }),
        status: 'answered' as const,
        resultJson: '{"x":123}',
        createdAt: 1,
      },
      {
        id: 'bad-conv',
        conversationId: 1,
        specJson: askSpecJson('bad-conv', 2),
        status: 'pending' as const,
        createdAt: 1,
      },
      {
        id: 'bad-conv',
        conversationId: 1,
        specJson: JSON.stringify({ id: 'bad-conv', conversationId: 1, title: 't', status: 'pending', fields: [] }),
        status: 'pending' as const,
        createdAt: 1,
      },
    ]
    for (const bad of badAsks) {
      assert.throws(() => store.putAsk(bad), isCode('store_data_corrupted'))
      assert.equal(store.getAsk(bad.id), undefined)
    }
  })

  it('database.close is idempotent: repeated close never throws', async (t) => {
    const { database } = await openTestStore(t, { prefix: 'helmx-store-idem-' })
    await database.close()
    await database.close()
  })

  it('parentToolCallId column on helmx_conversations persists cleanly without separate link table', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-link-' })
    const linkTable = await database.db.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'helmx_conversation_tool_links'",
    )
    assert.equal(linkTable, undefined)

    store.upsertConv(conv(20, { parentToolCallId: parentToolId }))
    await store.flushPublic()
    const row = await database.db.get<{ parent_tool_call_id: string | null }>(
      'SELECT parent_tool_call_id FROM helmx_conversations WHERE id = 20',
    )
    assert.equal(row?.parent_tool_call_id, parentToolId)

    store.upsertConv(conv(20, { parentToolCallId: undefined }))
    await store.flushPublic()
    const cleared = await database.db.get<{ parent_tool_call_id: string | null }>(
      'SELECT parent_tool_call_id FROM helmx_conversations WHERE id = 20',
    )
    assert.equal(cleared?.parent_tool_call_id, null)

    store.upsertConv(conv(20, { parentToolCallId: parentToolId }))
    store.upsertConv(conv(21))
    await store.flushPublic()
    await store.close()
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getConv(20)?.parentToolCallId, parentToolId)
    assert.equal(reopened.store.getConv(21)?.parentToolCallId, undefined)

    reopened.store.deleteConv(20)
    await reopened.store.flushPublic()
    assert.equal(await reopened.database.db.get('SELECT 1 AS x FROM helmx_conversations WHERE id = 20'), undefined)
  })

  it('helmx_artifacts persists and restores kinds; invalid kinds fail at write and load boundaries', async (t) => {
    const { dir, store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-art-' })
    for (const [id, kind, name, size, createdAt] of [
      ['art-up', 'upload', 'u.txt', 1, 10],
      ['art-reg', 'registered', 'r.txt', 2, 20],
      ['art-sp', 'spill', 's.txt', 3, 30],
    ] as const) {
      store.putArtifact({
        id,
        conversationId: 1,
        kind,
        name,
        path: `artifacts/1/${name}`,
        mimeType: 'text/plain',
        size,
        createdAt,
      })
    }
    assert.throws(
      () =>
        store.putArtifact({
          id: 'art-bad',
          conversationId: 1,
          kind: 'bogus' as never,
          name: 'b.txt',
          path: 'artifacts/1/b.txt',
          mimeType: 'text/plain',
          size: 1,
          createdAt: 40,
        }),
      HelmxError,
    )
    await store.flushPublic()
    await store.close()
    await database.close()

    const reopened = await reopen()
    assert.deepEqual(
      reopened.store.listArtifacts(1).map((a) => [a.id, a.kind]),
      [
        ['art-up', 'upload'],
        ['art-reg', 'registered'],
        ['art-sp', 'spill'],
      ],
    )
    await reopened.store.close()
    await reopened.database.close()

    const dbCorrupt = await openHelmxDatabase(dir)
    await dbCorrupt.db.run(
      "INSERT INTO helmx_artifacts (id, conversation_id, kind, name, path, mime_type, size, created_at) " +
        "VALUES ('art-corrupt', 1, 'bad_kind', 'x', 'artifacts/1/x', 'text/plain', 1, 50)",
    )
    await dbCorrupt.close()
    const dbReopen = await openHelmxDatabase(dir)
    t.onTestFinished(() => dbReopen.close().catch(() => {}))
    await assertRejectsCode(() => new HelmxStore(dbReopen).load(), 'store_data_corrupted')
  })

  it('FTS Chinese trigram, <3-char short queries, mixed AND, cross-column AND, and injection safety', async (t) => {
    const { store } = await openTestStore(t, { prefix: 'helmx-store-fts-cn-' })
    store.upsertConv(conv(1, { title: '数据库架构设计' }))
    store.upsertConv(conv(2, { title: '前端排障记录' }))
    store.upsertConv(conv(3, { title: 'AI 鉴权笔记' }))
    store.upsertConv(conv(4, { title: 'Special Punctuation' }))

    store.indexFts(1, 1, '数据库架构设计', '我们使用 SQLite WAL 模式与数据库连接池配置来优化查询。')
    store.indexFts(1, 2, '数据库架构设计', '登录接口在数据库连接异常时会触发重试。')
    store.indexFts(2, 1, '前端排障记录', '登录页面偶发白屏，排查缓存刷新与路由焦点。')
    store.indexFts(3, 1, 'AI 鉴权笔记', '确认 API 令牌走 SecretStash，不落库。')
    store.indexFts(
      4,
      1,
      'Special Punctuation',
      'Check foo_bar 100% "quoted" a*b [REDACTED] and NOT OR title:foo literally.',
    )

    const { hits: connPoolHits } = await store.search('连接池')
    assert.equal(connPoolHits.length, 1)
    assert.equal(connPoolHits[0]?.conversationId, 1)
    assert.equal(connPoolHits[0]?.title, '数据库架构设计')
    assertValidHighlights(connPoolHits[0]!, ['连接池'])

    const { hits: loginHits } = await store.search('登录')
    assert.equal(loginHits.length, 2)
    for (const hit of loginHits) assertValidHighlights(hit, ['登录'])

    const { hits: singleCn } = await store.search('白')
    assert.equal(singleCn.length, 1)
    assert.equal(singleCn[0]?.conversationId, 2)
    assertValidHighlights(singleCn[0]!, ['白'])

    const { hits: shortEn } = await store.search('ai')
    assert.equal(shortEn.length, 1)
    assert.equal(shortEn[0]?.conversationId, 3)
    assert.equal(shortEn[0]?.title, 'AI 鉴权笔记')
    assert.equal(shortEn[0]?.entryId, undefined)
    assert.deepEqual(shortEn[0]?.highlights, [])

    const { hits: mixedMatch } = await store.search('数据库 登录')
    assert.equal(mixedMatch.length, 1)
    assert.equal(mixedMatch[0]?.conversationId, 1)
    assert.equal(mixedMatch[0]?.entryId, 2)
    assertValidHighlights(mixedMatch[0]!, ['数据库', '登录'])

    assert.equal((await store.search('数据库 绝无')).hits.length, 0)
    assert.equal((await store.search('连接池 白屏')).hits.length, 0)

    const { hits: crossCol } = await store.search('架构 重试')
    assert.equal(crossCol.length, 1)
    assert.equal(crossCol[0]?.conversationId, 1)
    assert.equal(crossCol[0]?.entryId, 2)
    assertValidHighlights(crossCol[0]!, ['重试'])

    for (const q of ['foo_bar', '100%', 'a*b', '[REDACTED]', 'NOT', 'title:foo']) {
      const { hits } = await store.search(q)
      assert.equal(hits.length, 1, `literal query ${q} should match entry 4`)
      assert.equal(hits[0]?.conversationId, 4)
      assertValidHighlights(hits[0]!, [q])
    }

    store.upsertConv(conv(6, { title: 'Phrase Search' }))
    store.indexFts(6, 1, 'Phrase Search', 'Configure rate limit backoff for upstream gateway')
    store.indexFts(6, 2, 'Phrase Search', 'Rate of requests exceeds the configured limit')
    const { hits: phraseHits } = await store.search('"rate limit"')
    assert.equal(phraseHits.length, 1)
    assert.equal(phraseHits[0]?.conversationId, 6)
    assert.equal(phraseHits[0]?.entryId, 1)
    assertValidHighlights(phraseHits[0]!, ['rate limit'])

    const { hits: phrasePlusWord } = await store.search('"rate limit" gateway')
    assert.equal(phrasePlusWord.length, 1)
    assert.equal(phrasePlusWord[0]?.entryId, 1)
    assertValidHighlights(phrasePlusWord[0]!, ['rate limit', 'gateway'])

    const { hits: unclosedQuote } = await store.search('"quoted')
    assert.equal(unclosedQuote.length, 1)
    assert.equal(unclosedQuote[0]?.conversationId, 4)
    assert.deepEqual(await store.search('   \u0000  '), { hits: [], hasMore: false })
    const { hits: nulSplit } = await store.search('foo_bar\u0000100%')
    assert.equal(nulSplit.length, 1)
    assert.equal(nulSplit[0]?.conversationId, 4)

    const fifteenTerms = Array.from({ length: 15 }, (_, i) => `tok${String(i).padStart(2, '0')}`)
    store.upsertConv(conv(5, { title: 'Long Multi-Term' }))
    store.indexFts(5, 1, 'Long Multi-Term', fifteenTerms.join(' '))
    store.indexFts(5, 2, 'Long Multi-Term', fifteenTerms.slice(0, 14).join(' '))
    const { hits: allFifteenHits } = await store.search(fifteenTerms.join(' '))
    assert.equal(allFifteenHits.length, 1)
    assert.equal(allFifteenHits[0]?.entryId, 1)

    await assertRejectsCode(
      () => store.search(Array.from({ length: MAX_SEARCH_TERMS + 1 }, (_, i) => `t${i}`).join(' ')),
      'validation_error',
      400,
    )
    await assertRejectsCode(() => store.search('a'.repeat(MAX_SEARCH_QUERY_CHARS + 1)), 'validation_error', 400)

    const longToken = `https://example.invalid/${'segment-'.repeat(35)}end`
    assert.ok(longToken.length > 256 && longToken.length <= MAX_SEARCH_QUERY_CHARS)
    store.upsertConv(conv(6, { title: 'URL Trace' }))
    store.indexFts(6, 101, 'URL Trace', `prefix filler ${'context '.repeat(30)}${longToken} trailing text`)
    const { hits: longTokenHits } = await store.search(longToken)
    assert.equal(longTokenHits.length, 1)
    assert.equal(longTokenHits[0]?.entryId, 101)
    assertValidHighlights(longTokenHits[0]!, [longToken])
  })

  it('FTS relevance ranking, per-conversation cap, title return, and safe highlight invariants', async (t) => {
    const { store } = await openTestStore(t, { prefix: 'helmx-store-fts-rank-' })
    store.upsertConv(conv(1, { title: 'Kubernetes Deployment Guide' }))
    store.upsertConv(conv(2, { title: 'Misc Notes' }))
    store.upsertConv(conv(3, { title: 'Cluster Ops' }))
    for (let i = 1; i <= 5; i += 1) {
      store.indexFts(1, i, 'Kubernetes Deployment Guide', `Kubernetes cluster step ${i} for kubernetes rollout.`)
    }
    store.indexFts(2, 1, 'Misc Notes', 'Mentioned kubernetes once while reviewing logs.')
    store.indexFts(3, 1, 'Cluster Ops', 'Upgrading kubernetes control plane nodes.')

    const { hits } = await store.search('kubernetes')
    assert.equal(hits.filter((h) => h.conversationId === 1).length, 2)
    assert.equal(hits.length, 4)
    assert.equal(hits[0]?.conversationId, 1)
    assert.equal(hits[0]?.title, 'Kubernetes Deployment Guide')
    assert.ok(hits.some((h) => h.conversationId === 2) && hits.some((h) => h.conversationId === 3))
    for (const hit of hits) {
      assert.ok(!hit.snippet.includes('kubernetes...'))
      assertValidHighlights(hit, ['kubernetes'])
    }

    const { hits: singlePerConv } = await store.search('kubernetes', { limit: 10, maxPerConversation: 1 })
    assert.equal(singlePerConv.length, 3)
    assert.equal(new Set(singlePerConv.map((h) => h.conversationId)).size, 3)

    // Short-query ranking & title-only collapse
    store.upsertConv(conv(10, { title: '日常杂记' }))
    store.upsertConv(conv(11, { title: '配置中心' }))
    store.indexFts(10, 1, '日常杂记', '今天调整了一下系统配置。')
    store.indexFts(11, 1, '配置中心', '查看默认参数列表。')
    store.indexFts(11, 2, '配置中心', '好的收到。')
    store.indexFts(11, 3, '配置中心', 'ok')
    const { hits: shortRanked } = await store.search('配置')
    assert.equal(shortRanked.length, 2)
    assert.equal(shortRanked[0]?.conversationId, 11)
    assert.equal(shortRanked[0]?.entryId, undefined)
    assert.deepEqual(shortRanked[0]?.highlights, [])
    assert.equal(shortRanked[1]?.conversationId, 10)
    assert.equal(shortRanked[1]?.entryId, 1)
    assertValidHighlights(shortRanked[1]!, ['配置'])

    // Trigram title-only vs body+title
    store.upsertConv(conv(13, { title: '专属架构专题' }))
    store.indexFts(13, 1, '专属架构专题', 'ok')
    store.indexFts(13, 2, '专属架构专题', '收到')
    store.indexFts(13, 3, '专属架构专题', '好的')
    store.indexFts(
      13,
      4,
      '专属架构专题',
      `${'无关填充背景说明文字 '.repeat(40)} 这里详细记录了专属架构专题的落地细节。${'补充内容 '.repeat(40)}`,
    )
    store.upsertConv(conv(14, { title: '专属架构专题纯标题' }))
    store.indexFts(14, 1, '专属架构专题纯标题', '纯闲聊消息一')
    store.indexFts(14, 2, '专属架构专题纯标题', '纯闲聊消息二')
    const { hits: titleVsBody } = await store.search('专属架构专题')
    const c13Hits = titleVsBody.filter((h) => h.conversationId === 13)
    assert.equal(c13Hits.length, 1)
    assert.equal(c13Hits[0]?.entryId, 4)
    assertValidHighlights(c13Hits[0]!, ['专属架构专题'])
    const c14Hits = titleVsBody.filter((h) => h.conversationId === 14)
    assert.equal(c14Hits.length, 1)
    assert.equal(c14Hits[0]?.entryId, undefined)
    assert.deepEqual(c14Hits[0]?.highlights, [])

    // XSS / HTML safety
    store.upsertConv(conv(12, { title: '' }))
    store.indexFts(12, 1, '', 'Use <script>alert(1)</script> and <mark>数据库</mark> safely.')
    const { hits: xssHits } = await store.search('数据库')
    assert.equal(xssHits.length, 1)
    assert.equal(xssHits[0]?.title, undefined)
    assert.equal(xssHits[0]?.snippet, 'Use <script>alert(1)</script> and <mark>数据库</mark> safely.')
    assertValidHighlights(xssHits[0]!, ['数据库'])

    // Long text windowing & surrogate-pair safety
    const filler = '背景填充文字🚀用于测试窗口裁剪与代理对安全边界。'.repeat(12)
    const longBody = `${filler} 第一次提及数据库在这里。${filler} 核心诊断是数据库连接池与配置冲突导致超时，详见 ... 说明。 ${filler}`
    const built = buildSearchSnippet(longBody, ['数据库', '配置'])
    assert.ok(built.snippet.startsWith('...') && built.snippet.endsWith('...'))
    assert.ok(built.snippet.includes('数据库') && built.snippet.includes('配置'))
    assert.equal(hasUnpairedSurrogate(built.snippet), false)
    assertValidHighlights({ conversationId: 1, snippet: built.snippet, highlights: built.highlights }, ['数据库', '配置'])

    const ellipsisBuilt = buildSearchSnippet(longBody, ['...'])
    assert.ok(ellipsisBuilt.snippet.startsWith('...') && ellipsisBuilt.snippet.endsWith('...'))
    assert.ok(ellipsisBuilt.highlights.length >= 1)
    for (const r of ellipsisBuilt.highlights) {
      assert.ok(r.start >= 3 && r.end <= ellipsisBuilt.snippet.length - 3)
    }
  })

  it('FTS metadata filtering (profileId, ownedBy, topLevelOnly, limit) preserves standalone rows', async (t) => {
    const { store } = await openTestStore(t, { prefix: 'helmx-store-fts-filter-' })
    store.upsertConv(
      conv(1, { title: '部署规划', profileId: 'assistant', ownedBy: 'human', tags: ['prod', 'release'], updatedAt: 1000 }),
    )
    store.upsertConv(
      conv(2, {
        title: '部署子任务',
        profileId: 'assistant',
        ownedBy: 'helmx',
        parentConversationId: 1,
        tags: ['ci'],
        updatedAt: 2000,
      }),
    )
    store.upsertConv(conv(3, { title: '运维部署', profileId: 'ops', ownedBy: 'helmx', tags: ['prod'], updatedAt: 3000 }))
    store.upsertConv(
      conv(4, {
        title: '人工运维',
        profileId: 'ops',
        ownedBy: 'human',
        parentConversationId: 3,
        tags: ['incident'],
        updatedAt: 4000,
      }),
    )

    store.indexFts(1, 1, '部署规划', '部署 pipeline 优化与灰度上线。')
    store.indexFts(2, 1, '部署子任务', '部署 pipeline 子代理执行日志。')
    store.indexFts(3, 1, '运维部署', '部署 pipeline 自动巡检报告。')
    store.indexFts(4, 1, '人工运维', '部署 pipeline 人工排查记录。')
    store.indexFts(99, 1, '独立索引', '部署 pipeline 孤立测试记录。')

    const sortedIds = (hits: SearchHit[]) => hits.map((h) => h.conversationId).sort((a, b) => a - b)

    const unfilteredTrigram = await store.search('pipeline')
    assert.equal(unfilteredTrigram.hasMore, false)
    assert.deepEqual(sortedIds(unfilteredTrigram.hits), [1, 2, 3, 4, 99])
    const conv1Hit = unfilteredTrigram.hits.find((h) => h.conversationId === 1)!
    assert.equal(conv1Hit.profileId, 'assistant')
    assert.equal(conv1Hit.ownedBy, 'human')
    assert.equal(conv1Hit.updatedAt, 1000)
    assert.equal(unfilteredTrigram.hits.find((h) => h.conversationId === 99)!.profileId, undefined)

    assert.deepEqual(sortedIds((await store.search('部署')).hits), [1, 2, 3, 4, 99])
    assert.deepEqual(sortedIds((await store.search('pipeline', { topLevelOnly: false })).hits), [1, 2, 3, 4, 99])

    for (const q of ['pipeline', '部署', 'pipeline 部署']) {
      assert.deepEqual(sortedIds((await store.search(q, { profileId: 'ops' })).hits), [3, 4])
      assert.deepEqual(sortedIds((await store.search(q, { topLevelOnly: true })).hits), [1, 3])
    }
    for (const q of ['pipeline', '部署']) {
      assert.deepEqual(sortedIds((await store.search(q, { ownedBy: 'human' })).hits), [1, 4])
      assert.deepEqual(sortedIds((await store.search(q, { ownedBy: 'helmx' })).hits), [2, 3])
    }

    assert.deepEqual(sortedIds((await store.search('pipeline', { tag: 'prod' })).hits), [1, 3])
    assert.deepEqual(sortedIds((await store.search('部署', { updatedAfter: 2000, updatedBefore: 3000 })).hits), [2, 3])

    const page1 = await store.search('pipeline', { limit: 2, offset: 0 })
    const page2 = await store.search('pipeline', { limit: 2, offset: 2 })
    const page3 = await store.search('pipeline', { limit: 2, offset: 4 })
    assert.deepEqual([page1.hits.length, page1.hasMore], [2, true])
    assert.deepEqual([page2.hits.length, page2.hasMore], [2, true])
    assert.deepEqual([page3.hits.length, page3.hasMore], [1, false])
    assert.deepEqual(sortedIds([...page1.hits, ...page2.hits, ...page3.hits]), [1, 2, 3, 4, 99])

    const combined = await store.search('pipeline 部署', {
      profileId: 'assistant',
      ownedBy: 'human',
      topLevelOnly: true,
      limit: 1,
    })
    assert.deepEqual(combined.hits.map((h) => h.conversationId), [1])
    assert.equal(combined.hasMore, false)

    const limited = await store.search('pipeline', { limit: 2 })
    assert.equal(limited.hits.length, 2)
    assert.equal(limited.hasMore, true)

    store.setConvOwnership(1, 'helmx')
    assert.deepEqual(sortedIds((await store.search('pipeline', { ownedBy: 'helmx', topLevelOnly: true })).hits), [1, 3])
    assert.ok((await store.search('pipeline', { maxPerConversation: 20 })).hits.length >= 1)

    const badOptions: Array<Record<string, unknown>> = [
      { profileId: '' }, { profileId: '   ' }, { ownedBy: 'bot' }, { topLevelOnly: 'yes' }, { tag: '' },
      { updatedAfter: -1 }, { updatedBefore: -1 }, { updatedAfter: 2000, updatedBefore: 1000 },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: 101 },
      { offset: -1 }, { offset: 1.5 }, { offset: 10_001 },
      { maxPerConversation: 0 }, { maxPerConversation: -1 }, { maxPerConversation: 1.5 }, { maxPerConversation: 21 },
    ]
    for (const bad of badOptions) {
      await assertRejectsCode(() => store.search('pipeline', bad as never), 'validation_error', 400)
      await assertRejectsCode(() => store.search('   ', bad as never), 'validation_error', 400)
    }
  })

  it('FTS missing table recreate, crash-safe pending rebuild flag, and steady-state zero-rebuild', async (t) => {
    const { dir, store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-fts-ddl-' })
    assert.equal(store.needsFtsRebuild, false)
    store.upsertConv(conv(1, { title: '旧会话' }))
    store.indexFts(1, 1, '旧会话', '数据库连接池')
    await store.close()
    await database.close()

    const raw = new DatabaseSync(join(dir, 'state.sqlite'))
    raw.exec('DROP TABLE helmx_conversation_fts')
    raw.exec(`DELETE FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}'`)
    raw.close()

    const recreated = await reopen()
    assert.equal(recreated.store.needsFtsRebuild, true)
    const ddlRow = await recreated.database.db.get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'helmx_conversation_fts'",
    )
    assert.match(ddlRow?.sql ?? '', /tokenize\s*=\s*['"]?trigram/i)
    await recreated.store.close()
    await recreated.database.close()

    const crashedRetry = await reopen()
    assert.equal(crashedRetry.store.needsFtsRebuild, true)
    await crashedRetry.store.rebuildFts(async (index) => {
      index(1, 1, '旧会话', '数据库连接池')
    })
    assert.equal(crashedRetry.store.needsFtsRebuild, false)
    const verRow = await crashedRetry.database.db.get<{ value: number }>(
      'SELECT value FROM helmx_seq WHERE key = ?',
      FTS_SCHEMA_VERSION_KEY,
    )
    assert.equal(verRow?.value, FTS_SCHEMA_VERSION)
    await crashedRetry.store.close()
    await crashedRetry.database.close()

    const steady = await reopen()
    assert.equal(steady.store.needsFtsRebuild, false)
    assert.equal((await steady.store.search('连接池')).hits.length, 1)
  })

  it('FTS rebuildFts preserves concurrent writes, title updates, deletions, and serializes calls', async (t) => {
    const { store } = await openTestStore(t, { prefix: 'helmx-store-fts-race-' })
    store.upsertConv(conv(20, { title: 't20' }))
    store.upsertConv(conv(21, { title: 'old-21' }))
    store.upsertConv(conv(22, { title: 'to-delete-22' }))
    store.upsertConv(conv(23, { title: 'rewind-23' }))
    await store.flushPublic()

    const replayEntered = deferred()
    const replayRelease = deferred()
    const rebuild1 = store.rebuildFts(async (index) => {
      index(21, 1, 'old-21', 'alpha history entry')
      index(22, 1, 'to-delete-22', 'ghostconv should vanish')
      index(23, 1, 'rewind-23', 'rewoundentry should vanish')
      index(23, 2, 'rewind-23', 'keptentry survives')
      replayEntered.resolve()
      await replayRelease.promise
    })

    await replayEntered.promise
    store.indexFts(20, 99, 't20', 'concurrent live write 中文增量')
    store.upsertConv(conv(21, { title: 'renamed-during-rebuild', updatedAt: 5000 }))
    store.deleteConv(22)
    store.removeFtsEntries(23, [1])
    replayRelease.resolve()
    await rebuild1

    const { hits: liveHits } = await store.search('中文增量')
    assert.equal(liveHits.length, 1)
    assert.equal(liveHits[0]?.conversationId, 20)
    assert.equal(liveHits[0]?.entryId, 99)

    const { hits: renamedHits } = await store.search('alpha')
    assert.equal(renamedHits.length, 1)
    assert.equal(renamedHits[0]?.title, 'renamed-during-rebuild')
    assert.equal((await store.search('ghostconv')).hits.length, 0)
    assert.equal((await store.search('rewoundentry')).hits.length, 0)
    assert.equal((await store.search('keptentry')).hits.length, 1)

    const order: string[] = []
    const gate1 = deferred()
    const entered1 = deferred()
    const first = store.rebuildFts(async (index) => {
      order.push('r1-start')
      index(20, 99, 't20', 'firstpass token')
      entered1.resolve()
      await gate1.promise
      order.push('r1-end')
    })
    await entered1.promise
    const second = store.rebuildFts(async (index) => {
      order.push('r2-start')
      index(20, 99, 't20', 'secondpass token')
      order.push('r2-end')
    })
    gate1.resolve()
    await Promise.all([first, second])
    assert.deepEqual(order, ['r1-start', 'r1-end', 'r2-start', 'r2-end'])
    assert.equal((await store.search('secondpass')).hits.length, 1)
    assert.equal((await store.search('firstpass')).hits.length, 0)
  })

  it('persists runDurationMs/runStartedAt across reload and derives earliestPendingAskCreatedAt', async (t) => {
    const { store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-timing-' })
    store.upsertConv(conv(30, { runDurationMs: 12_345, runStartedAt: 9_876_543 }))
    store.upsertConv(conv(31, { runDurationMs: 0 }))
    await store.flushPublic()

    assert.equal(store.earliestPendingAskCreatedAt(30), undefined)
    for (const [id, convId, status, createdAt, settledAt] of [
      ['ask-other', 31, 'pending', 100, undefined],
      ['ask-settled', 30, 'answered', 150, 160],
      ['ask-late', 30, 'pending', 500, undefined],
      ['ask-early', 30, 'pending', 300, undefined],
    ] as const) {
      store.putAsk({
        id,
        conversationId: convId,
        specJson: askSpecJson(id, convId, { status }),
        status,
        createdAt,
        ...(settledAt !== undefined ? { settledAt } : {}),
      })
    }
    assert.equal(store.earliestPendingAskCreatedAt(30), 300)

    const blockedSummary = summaryOf({
      meta: store.getConv(30)!,
      status: 'blocked',
      pendingAskCount: 2,
      doing: 'thinking...',
      lastEntryId: 0,
      pendingAskSince: store.earliestPendingAskCreatedAt(30),
    })
    assert.equal(blockedSummary.runDurationMs, 12_345)
    assert.equal(blockedSummary.runStartedAt, 9_876_543)
    assert.equal(blockedSummary.pendingAskSince, 300)

    const unblockedSummary = summaryOf({
      meta: store.getConv(30)!,
      status: 'working',
      pendingAskCount: 0,
      doing: 'thinking...',
      lastEntryId: 0,
      pendingAskSince: 300,
    })
    assert.equal('pendingAskSince' in unblockedSummary, false)

    store.putAsk({
      id: 'ask-early',
      conversationId: 30,
      specJson: askSpecJson('ask-early', 30, { status: 'answered' }),
      status: 'answered',
      createdAt: 300,
      settledAt: 600,
    })
    assert.equal(store.earliestPendingAskCreatedAt(30), 500)
    await store.flushPublic()
    await store.close()
    await database.close()

    const reopened = await reopen()
    assert.equal(reopened.store.getConv(30)?.runDurationMs, 12_345)
    assert.equal(reopened.store.getConv(30)?.runStartedAt, 9_876_543)
    assert.equal(reopened.store.getConv(31)?.runDurationMs, 0)
    assert.equal(reopened.store.getConv(31)?.runStartedAt, undefined)
    assert.equal(reopened.store.earliestPendingAskCreatedAt(30), 500)

    reopened.store.upsertConv({ ...reopened.store.getConv(30)!, runStartedAt: undefined })
    await reopened.store.flushPublic()
    await reopened.store.close()
    await reopened.database.close()

    const reopened2 = await reopen()
    const meta30 = reopened2.store.getConv(30)!
    assert.equal(meta30.runDurationMs, 12_345)
    assert.equal(meta30.runStartedAt, undefined)
    const idleSummary = summaryOf({ meta: meta30, status: 'idle', pendingAskCount: 0 })
    assert.equal(idleSummary.runDurationMs, 12_345)
    assert.equal('runStartedAt' in idleSummary, false)
  })

  it('FTS v4 helmx_fts_map handles point ops without full scan and coalesces setEventSeq bursts', async (t) => {
    assert.equal(FTS_SCHEMA_VERSION, 4)
    const { store, database } = await openTestStore(t, { prefix: 'helmx-store-fts-v4-' })
    store.upsertConv(conv(77, { title: 'Alpha Project' }))
    store.indexFts(77, 1, 'Alpha Project', 'first bravo needle message')
    store.indexFts(77, 42, 'Alpha Project', 'second delta payload')

    const { hits: initialHits } = await store.search('Alpha needle')
    assert.equal(initialHits.length, 1)
    assert.equal(initialHits[0]!.conversationId, 77)
    assert.equal(initialHits[0]!.entryId, 1)

    store.upsertConv(conv(77, { title: 'Omega Project' }))
    assert.equal((await store.search('Alpha needle')).hits.length, 0)
    assert.equal((await store.search('Omega needle')).hits.length, 1)

    store.removeFtsEntries(77, [42])
    assert.equal((await store.search('delta')).hits.length, 0)
    const { hits: afterRemoveHits } = await store.search('Omega needle')
    assert.equal(afterRemoveHits.length, 1)
    assert.equal(afterRemoveHits[0]!.entryId, 1)

    for (const badId of [0, -1, 1.5, 'entry:1' as never]) {
      assert.throws(() => store.indexFts(77, badId, 'Omega Project', 'bad'), isCode('validation_error', 400))
      assert.throws(() => store.removeFtsEntries(77, [badId]), isCode('validation_error', 400))
    }

    let seqWrites = 0
    const realDb = database.db as unknown as { run: (sql: string, ...params: unknown[]) => Promise<unknown> }
    const origRun = realDb.run.bind(database.db)
    realDb.run = (sql: string, ...params: unknown[]) => {
      if (sql.includes('INSERT INTO helmx_seq')) seqWrites += 1
      return origRun(sql, ...params)
    }
    for (let s = 1; s <= 50; s += 1) store.setEventSeq(s)
    assert.equal(store.eventSeqNow, 50)
    await store.flushPublic()
    assert.ok(seqWrites >= 1 && seqWrites <= 2, `expected coalesced writes (1..2), got ${seqWrites}`)

    store.putAsk({
      id: 'ask-77',
      conversationId: 77,
      specJson: askSpecJson('ask-77', 77, { title: 'q' }),
      status: 'pending',
      createdAt: 100,
    })
    store.putPluginSessionDoc('builtin:workflow', 'runs', 77, '{"ok":true}')
    store.deleteConv(77)
    assert.equal(store.listAsksByConversation(77).length, 0)
    assert.equal(store.getPluginSessionDoc('builtin:workflow', 'runs', 77), undefined)
    assert.equal((await store.search('Omega')).hits.length, 0)
    await store.flushPublic()
  })

  it('FTS v3 legacy schema upgrades cleanly to v4 INTEGER and rejects legacy string rows', async (t) => {
    const { dir, store, database, reopen } = await openTestStore(t, { prefix: 'helmx-store-v3-' })
    store.upsertConv(conv(1, { title: 'Legacy v3 Conv' }))
    await store.close()
    await database.close()

    const raw = new DatabaseSync(join(dir, 'state.sqlite'))
    raw.exec(`
      DROP TABLE helmx_fts_map;
      DROP TABLE helmx_conversation_fts;
      CREATE TABLE helmx_fts_map (
        conversation_id INTEGER NOT NULL,
        entry_id TEXT NOT NULL,
        fts_rowid INTEGER NOT NULL UNIQUE,
        PRIMARY KEY (conversation_id, entry_id)
      );
      CREATE VIRTUAL TABLE helmx_conversation_fts USING fts5(
        conversation_id UNINDEXED, entry_id UNINDEXED, title, body, tokenize='trigram'
      );
    `)
    raw
      .prepare(
        'INSERT INTO helmx_conversation_fts (rowid, conversation_id, entry_id, title, body) VALUES (1, 1, ?, ?, ?)',
      )
      .run('input:req-legacy', 'Legacy v3 Conv', 'legacy v3 payload')
    raw
      .prepare('INSERT INTO helmx_fts_map (conversation_id, entry_id, fts_rowid) VALUES (1, ?, 1)')
      .run('input:req-legacy')
    raw
      .prepare('INSERT INTO helmx_seq (key, value) VALUES (?, 3) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(FTS_SCHEMA_VERSION_KEY)
    raw.close()

    const upgraded = await reopen()
    assert.equal(upgraded.store.needsFtsRebuild, true)
    const mapCols = await upgraded.database.db.all<{ name: string; type: string; notnull: number }>(
      "PRAGMA table_info('helmx_fts_map')",
    )
    const entryIdCol = mapCols.find((c) => c.name === 'entry_id')
    assert.equal(entryIdCol?.type.toUpperCase(), 'INTEGER')
    assert.equal(entryIdCol?.notnull, 1)
    assert.equal((await upgraded.store.search('legacy')).hits.length, 0)
    await upgraded.store.close()
    await upgraded.database.close()

    const retry = await reopen()
    assert.equal(retry.store.needsFtsRebuild, true)
    await retry.store.rebuildFts(async (index) => {
      index(1, 10, 'Legacy v3 Conv', 'rebuilt integer entry payload')
    })
    assert.equal(retry.store.needsFtsRebuild, false)
    const { hits } = await retry.store.search('rebuilt integer')
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.entryId, 10)
    await retry.store.close()
    await retry.database.close()

    const tamper = new DatabaseSync(join(dir, 'state.sqlite'))
    tamper
      .prepare('INSERT INTO helmx_conversation_fts (conversation_id, entry_id, title, body) VALUES (1, ?, ?, ?)')
      .run('entry:legacy-corrupt', 'Legacy v3 Conv', 'corrupt string marker')
    tamper.close()

    const checked = await reopen()
    await assertRejectsCode(() => checked.store.search('corrupt string marker'), 'fts_corrupt', 500)
  })

  it('SqliteMirrorQueue FIFO/fail-closed/drain; ask-repo validators reject bad shapes', async (t) => {
    const dir = useTempDir(t, 'helmx-store-queue-')
    const database = await openHelmxDatabase(dir)
    t.onTestFinished(() => database.close().catch(() => {}))

    const order: string[] = []
    let reportedCount = 0
    const queue = new SqliteMirrorQueue(database.db, {
      onError: () => {
        reportedCount += 1
        throw new Error('sink threw')
      },
    })
    const firstGate = deferred()
    queue.enqueue(async () => {
      await firstGate.promise
      order.push('first')
    })
    queue.enqueue(async () => { order.push('second') })
    const boom = new Error('write boom')
    queue.enqueue(async () => { throw boom })
    firstGate.resolve()

    await assertRejectsCode(() => queue.flushPublic(), 'store_flush_failed')
    assert.deepEqual(order, ['first', 'second'])
    assert.equal(reportedCount, 1)
    assert.equal(queue.error, boom)
    assert.throws(() => queue.enqueue(async () => {}), isCode('store_flush_failed'))
    assert.equal(await queue.close(), boom)
    assert.throws(() => queue.assertWritable(), isCode('store_closed'))

    assert.equal(
      parseStoredAskSpec('spec', askSpecJson('a1', 1, { title: 'Approve' }), {
        id: 'a1',
        conversationId: 1,
        status: 'pending',
      }).id,
      'a1',
    )
    const localizedSpec = askSpecJson('a2', 1, {
      title: { en: 'Approve', 'zh-CN': '审批' },
      description: { en: 'Desc', 'zh-CN': '描述' },
      fields: [
        {
          name: 'decision',
          label: { en: 'Decision', 'zh-CN': '决策' },
          type: 'select',
          options: [{ value: 'approve', label: { en: 'Approve', 'zh-CN': '批准' } }],
        },
        {
          name: 'executionModel',
          label: { en: 'Model', 'zh-CN': '模型' },
          type: 'model',
          thinkingLevelField: 'executionThinkingLevel',
        },
      ],
    })
    assert.equal(parseStoredAskSpec('spec', localizedSpec, { id: 'a2', conversationId: 1, status: 'pending' }).id, 'a2')

    const badSpecs: Array<[string, { id: string; conversationId: number; status: 'pending' }]> = [
      [
        askSpecJson('a-bad-thinking', 1, {
          title: 'Bad',
          fields: [{ name: 'x', label: 'X', type: 'text', thinkingLevelField: 'lvl' }],
        }),
        { id: 'a-bad-thinking', conversationId: 1, status: 'pending' },
      ],
      [askSpecJson('a3', 1, { title: { fr: 'Oui' } }), { id: 'a3', conversationId: 1, status: 'pending' }],
      ['{"id":"wrong"}', { id: 'a1', conversationId: 1, status: 'pending' }],
    ]
    for (const [spec, meta] of badSpecs) {
      assert.throws(() => parseStoredAskSpec('spec', spec, meta), isCode('store_data_corrupted'))
    }
    assert.deepEqual(parseStoredAskResult('result', '{"ok":"yes"}'), { ok: 'yes' })
    assert.throws(() => parseStoredAskResult('result', '{"ok":1}'), isCode('store_data_corrupted'))
  })
})

function assertValidHighlights(hit: SearchHit, expectedTerms: readonly string[]): void {
  assert.ok(Array.isArray(hit.highlights) && hit.highlights.length >= 1, `missing highlights: ${hit.snippet}`)
  const loweredTerms = expectedTerms.map((t) => t.toLowerCase())
  let prevEnd = -1
  for (const r of hit.highlights) {
    assert.ok(Number.isInteger(r.start) && Number.isInteger(r.end))
    assert.ok(r.start >= 0 && r.start < r.end && r.end <= hit.snippet.length)
    assert.ok(r.start > prevEnd, `ranges not strictly ascending: prevEnd=${prevEnd}, start=${r.start}`)
    const slice = hit.snippet.slice(r.start, r.end).toLowerCase()
    assert.ok(loweredTerms.some((t) => slice.includes(t)), `"${slice}" not in [${expectedTerms.join(', ')}]`)
    prevEnd = r.end
  }
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}
