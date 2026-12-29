import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import type { PluginSessionDocHandle } from '@helmx/protocol'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { purgeUnreferencedTombstones } from '../src/runtime/store/pi-gc.js'
import { collectReachableConversationIds, collectReclaimableTombstonedIds } from '../src/runtime/conversation-reachability.js'
import { createDiagnosticEmitter } from '../src/runtime/diagnostics.js'
import { assertRejectsCode, withResource, useTempDir } from './helpers.js'
import { withRawDb } from './helpers/store-fixture.js'
import { submitAndWait, openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

const ZERO_COUNTS = { conversations: 0, entries: 0, tasks: 0, submissions: 0, documents: 0, documentRevisions: 0, recordIds: 0, artifacts: 0 }

function inspectConversationRows(dbPath: string, cid: number) {
  return withRawDb(dbPath, (db) => {
    const count = (sql: string, ...params: Array<number | string>) => Number((db.prepare(sql).get(...params) as { c: number } | undefined)?.c ?? 0)
    const ids = (sql: string, ...params: Array<number | string>) => (db.prepare(sql).all(...params) as Array<{ id: number }>).map((r) => r.id)
    const docIds = ids(
      `SELECT id FROM pi_documents WHERE (scope_kind = 'conversation' AND owner_id = ?) OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))`,
      cid, cid,
    )
    const taskIds = ids('SELECT id FROM pi_tasks WHERE conversation_id = ?', cid)
    const entryIds = ids('SELECT id FROM pi_entries WHERE conversation_id = ?', cid)
    const submissionIds = ids('SELECT id FROM pi_submissions WHERE conversation_id = ?', cid)
    const allIds = [cid, ...docIds, ...taskIds, ...entryIds, ...submissionIds]
    return {
      counts: {
        conversations: count('SELECT COUNT(*) AS c FROM pi_conversations WHERE id = ?', cid),
        entries: entryIds.length,
        tasks: taskIds.length,
        submissions: submissionIds.length,
        documents: docIds.length,
        documentRevisions: docIds.length === 0 ? 0 : count(`SELECT COUNT(*) AS c FROM pi_document_revisions WHERE document_id IN (${docIds.map(() => '?').join(',')})`, ...docIds),
        recordIds: allIds.length === 0 ? 0 : count(`SELECT COUNT(*) AS c FROM pi_record_ids WHERE id IN (${allIds.map(() => '?').join(',')})`, ...allIds),
        artifacts: count('SELECT COUNT(*) AS c FROM helmx_artifacts WHERE conversation_id = ?', cid),
      },
      tombstoned: count('SELECT COUNT(*) AS c FROM helmx_tombstones WHERE id = ?', cid) > 0,
      nextId: Number((db.prepare('SELECT next_id FROM pi_durable_metadata WHERE singleton = 1').get() as { next_id: string }).next_id),
      autoVacuum: Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum),
    }
  }, true)
}

describe('boot-time pi_* tombstone GC & reachability', () => {
  it('keeps the upload authorization horizon separate from unbounded garbage collection', async (t) => {
    const { conversations } = await openTestRuntime(t)
    for (let id = 2; id <= 50; id++) conversations.recordForkSource(id, id - 1)
    for (const [ancestor, expected] of [[50, true], [18, true], [17, false], [1, false], [51, false]] as const) {
      assert.equal(conversations.isArtifactAuthorized(50, ancestor), expected, `ancestor ${ancestor}`)
    }
  })

  it('reachability walks >32 hops without truncation, terminates on cycles, and purges 7 pi_* tables + artifacts monotonically', async (t) => {
    const parents = new Map<number, number[]>()
    for (let id = 2; id <= 50; id++) parents.set(id, [id - 1])
    parents.set(100, [101]); parents.set(101, [100])
    const retained = collectReachableConversationIds([50, 100], (id) => parents.get(id) ?? [])
    assert.ok(retained.has(1) && retained.has(25) && retained.has(101))
    const tombstoned = new Set(Array.from({ length: 49 }, (_, i) => i + 1))
    const reclaimable = collectReclaimableTombstonedIds(50, [49], (id) => parents.get(id) ?? [], (id) => tombstoned.has(id), new Set())
    assert.ok(reclaimable.length === 49 && reclaimable.includes(1))

    const dir = useTempDir(t, 'helmx-pi-gc-basic-')
    const dbPath = join(dir, 'state.sqlite')
    const conv2Id = await withResource(openRuntime(dir), async (rt1) => {
      rt1.__faux.setResponses([fauxAssistantMessage('reply on root #1'), fauxAssistantMessage('reply on conv #2')])
      await submitAndWait(rt1.conversations, 1, 'hello root')
      await rt1.artifacts.writeUploaded(1, { name: 'root.txt', bytes: Buffer.from('root body'), mimeType: 'text/plain' })
      const conv2 = await rt1.conversations.createConversation({ title: 'conv-two' })
      await submitAndWait(rt1.conversations, conv2.id, 'hello conv2')
      await rt1.artifacts.writeUploaded(conv2.id, { name: 'two.txt', bytes: Buffer.from('conv2 body'), mimeType: 'text/plain' })
      await rt1.conversations.deleteConversation(1)
      await rt1.conversations.deleteConversation(conv2.id)
      return conv2.id
    })

    const before1 = inspectConversationRows(dbPath, 1)
    const before2 = inspectConversationRows(dbPath, conv2Id)
    assert.ok(before1.autoVacuum === 2 && before1.tombstoned && before1.counts.entries > 0 && before2.counts.entries > 0)
    const nextIdBefore = before2.nextId

    await withResource(openRuntime(dir), async (rt2) => {
      assert.equal(rt2.conversations.listConversations().length, 0)
      assert.ok((await rt2.conversations.createConversation({ title: 'after-gc' })).id >= nextIdBefore)
    })

    for (const id of [1, conv2Id]) {
      const after = inspectConversationRows(dbPath, id)
      assert.deepEqual(after.counts, ZERO_COUNTS)
      assert.ok(after.tombstoned && after.nextId >= nextIdBefore)
      assert.equal(existsSync(join(dir, 'artifacts', String(id))), false)
    }
  })

  it('keeps the parent of a cascaded child reachable only through surviving forks until the last fork is deleted', async (t) => {
    const dir = useTempDir(t, 'helmx-gc-cascade-fork-')
    const dbPath = join(dir, 'state.sqlite')
    const { parent, child, fork, otherFork, artifact } = await withResource(openRuntime(dir), async (rt) => {
      const { conversations } = rt
      const parent = await conversations.createConversation({ title: 'A' })
      const child = await conversations.createConversation({ title: 'B', parentConversationId: parent.id })
      const artifact = await rt.artifacts.writeUploaded(parent.id, { name: 'a.txt', bytes: Buffer.from('A'), mimeType: 'text/plain' })
      await rt.artifacts.writeUploaded(child.id, { name: 'b.txt', bytes: Buffer.from('B'), mimeType: 'text/plain' })
      rt.__faux.setResponses([fauxAssistantMessage('anchor')])
      await submitAndWait(conversations, child.id, 'seed B')
      const fork = await conversations.forkConversation(child.id)
      const otherFork = await conversations.forkConversation(child.id)
      assert.equal(fork.parentConversationId, undefined)
      assert.equal((await conversations.resolveAuthorizedAttachments(fork.id, [artifact.id])).length, 1)
      await conversations.deleteConversation(parent.id)
      assert.equal(Buffer.from((await conversations.readAuthorizedArtifact(fork.id, artifact.id)).bytes).toString(), 'A')
      await assertRejectsCode(() => conversations.readAuthorizedArtifact(1, artifact.id), 'artifact_forbidden', 403)
      return { parent, child, fork, otherFork, artifact }
    })

    await withResource(openRuntime(dir), async (rt) => {
      const { conversations } = rt
      for (const { id } of [parent, child]) {
        const rows = inspectConversationRows(dbPath, id)
        assert.ok(rows.tombstoned && rows.counts.conversations === 1 && rows.counts.artifacts === 1)
      }
      await conversations.deleteConversation(fork.id)
      assert.equal(Buffer.from((await conversations.readAuthorizedArtifact(otherFork.id, artifact.id)).bytes).toString(), 'A')
      assert.equal((await conversations.resolveAuthorizedAttachments(otherFork.id, [artifact.id])).length, 1)
      await assertRejectsCode(() => conversations.resolveAuthorizedAttachments(1, [artifact.id]), 'artifact_forbidden', 403)
      await assertRejectsCode(() => conversations.readAuthorizedArtifact(1, artifact.id), 'artifact_forbidden', 403)
      await conversations.deleteConversation(otherFork.id)
      for (const { id } of [parent, child]) {
        assert.deepEqual(await rt.artifacts.listFiles(id), [])
      }
    })
    for (const { id } of [parent, child]) assert.equal(inspectConversationRows(dbPath, id).counts.artifacts, 0)
    await withResource(openRuntime(dir), async () => {
      for (const { id } of [parent, child]) assert.deepEqual(inspectConversationRows(dbPath, id).counts, ZERO_COUNTS)
      assert.deepEqual(withRawDb(dbPath, db => db.prepare('SELECT id FROM helmx_tombstone_parents').all(), true), [])
    })
  })

  it('protects multi-hop forked ancestors & unmirrored forks, purges chain + disk artifacts, and fails safe on schema mismatch', async (t) => {
    const dir = useTempDir(t, 'helmx-pi-gc-fork-')
    const dbPath = join(dir, 'state.sqlite')
    const privateRows = (id: number) => withRawDb(dbPath, db => db.prepare(
      "SELECT value FROM helmx_plugin_session_docs WHERE plugin_id = 'test:private' AND conversation_id = ?",
    ).all(id).length, true)
    const { idA, idB, idC } = await withResource(openRuntime(dir), async (rt1) => {
      rt1.__faux.setResponses([fauxAssistantMessage('ancestor A secret answer'), fauxAssistantMessage('middle hop B answer'), fauxAssistantMessage('leaf C answer')])
      const convA = await rt1.conversations.createConversation({ title: 'A' })
      await submitAndWait(rt1.conversations, convA.id, 'prompt A')
      await rt1.artifacts.writeUploaded(convA.id, { name: 'a-note.txt', bytes: Buffer.from('shared'), mimeType: 'text/plain' })
      const convB = await rt1.conversations.forkConversation(convA.id)
      await submitAndWait(rt1.conversations, convB.id, 'prompt B')
      const convC = await rt1.conversations.forkConversation(convB.id)
      await submitAndWait(rt1.conversations, convC.id, 'prompt C')
      let privateDoc!: PluginSessionDocHandle<number>
      await rt1.plugins.register({
        id: 'test:private',
        definePlugin(ctx) { privateDoc = ctx.sessionDoc('notes', 0) },
      })
      for (const { id } of [convA, convB, convC]) privateDoc.set(id, 1)
      await privateDoc.flush()
      await rt1.plugins.disable('test:private')
      assert.deepEqual([convA, convB, convC].map(c => privateRows(c.id)), [1, 1, 1])
      await rt1.conversations.deleteConversation(convA.id)
      await rt1.conversations.deleteConversation(convB.id)
      assert.deepEqual([convA, convB, convC].map(c => privateRows(c.id)), [0, 0, 1])
      return { idA: convA.id, idB: convB.id, idC: convC.id }
    })

    await withResource(openRuntime(dir), async (rt2) => {
      const texts = JSON.stringify((await rt2.conversations.getConversationDetail(idC, { limit: 100 })).entries)
      assert.match(texts, /ancestor A secret answer/)
      assert.match(texts, /middle hop B answer/)
      assert.ok(inspectConversationRows(dbPath, idA).counts.conversations === 1 && inspectConversationRows(dbPath, idA).counts.artifacts === 1)
      assert.ok(inspectConversationRows(dbPath, idB).counts.conversations === 1)
      assert.deepEqual([idA, idB, idC].map(privateRows), [0, 0, 1])
      await rt2.conversations.deleteConversation(idC)
      assert.equal(privateRows(idC), 0)
    })

    // Unmirrored fork D protects ancestor A while B & C purge
    const idD = 999_001
    withRawDb(dbPath, (raw) => {
      raw.prepare('INSERT INTO pi_record_ids (id, record_type) VALUES (?, ?)').run(idD, 'conversation')
      raw.prepare('INSERT INTO pi_conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, NULL, ?)').run(
        idD, JSON.stringify({ id: idD, parent: { conversationId: idA, at: 1 }, ownership: { kind: 'ownerless' } }),
      )
    })
    const database = await openHelmxDatabase(dir)
    try {
      const gcRes = await purgeUnreferencedTombstones({ db: database.db, dataDir: dir })
      assert.ok(gcRes.purgedConversationIds.includes(idB) && gcRes.purgedConversationIds.includes(idC) && gcRes.retainedTombstoneIds.includes(idA))
    } finally {
      await database.close()
    }

    const residualDir = join(dir, 'artifacts', String(idA))
    await mkdir(residualDir, { recursive: true })
    await writeFile(join(residualDir, 'stale.txt'), 'residual')
    withRawDb(dbPath, (raw) => {
      raw.prepare('DELETE FROM pi_conversations WHERE id = ?').run(idD)
      raw.prepare('DELETE FROM pi_record_ids WHERE id = ?').run(idD)
    })
    await withResource(openRuntime(dir), async (rt3) => {
      assert.equal(rt3.conversations.listConversations().some((c) => c.id === idA || c.id === idB || c.id === idC), false)
    })
    assert.deepEqual(inspectConversationRows(dbPath, idA).counts, ZERO_COUNTS)
    assert.equal(existsSync(residualDir), false)

    // Schema guard: unknown pi_* table & version mismatch both skip with warn diagnostics
    const gDir = useTempDir(t, 'helmx-pi-gc-guard-')
    const gDb = join(gDir, 'state.sqlite')
    await withResource(openRuntime(gDir), async (rt) => {
      rt.__faux.setResponses([fauxAssistantMessage('hello')])
      await rt.conversations.submitInput(1, 'hi'); await rt.conversations.waitForIdle(1)
      await rt.conversations.deleteConversation(1)
    })
    withRawDb(gDb, (raw) => raw.exec('CREATE TABLE pi_future_blobs (id INTEGER PRIMARY KEY)'))
    const warnings: string[] = []
    const emitDiagnostic = createDiagnosticEmitter({ sink: (e) => { if (e.level === 'warn') warnings.push(e.message) } })

    const db1 = await openHelmxDatabase(gDir)
    try {
      const res = await purgeUnreferencedTombstones({ db: db1.db, dataDir: gDir, emitDiagnostic })
      assert.equal(res.skippedReason, 'schema_mismatch')
      assert.deepEqual(res.purgedConversationIds, [])
      assert.match(warnings[0]!, /pi_future_blobs/)
    } finally { await db1.close() }
    assert.equal(inspectConversationRows(gDb, 1).counts.conversations, 1)

    withRawDb(gDb, (raw) => {
      raw.exec('DROP TABLE pi_future_blobs')
      raw.exec('UPDATE pi_durable_schema SET version = 99 WHERE singleton = 1')
    })
    const db2 = await openNodeSqliteDatabase(gDb)
    try {
      const res = await purgeUnreferencedTombstones({ db: db2, dataDir: gDir, emitDiagnostic })
      assert.equal(res.skippedReason, 'schema_mismatch')
      assert.match(warnings[1]!, /version mismatch/)
    } finally { await db2.close() }
    assert.equal(inspectConversationRows(gDb, 1).counts.conversations, 1)
  })
})
