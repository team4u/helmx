/**
 * Boot-time physical GC for tombstoned durable conversations (`pi_*` 7-table purge + residual artifacts),
 * unbounded reachability traversal, `#1` root short-circuit, `auto_vacuum = INCREMENTAL`, schema guard,
 * and `setEnvResolver` tombstone isolation.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { openNodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { openHelmxDatabase } from '../src/runtime/sqlite.js'
import { purgeUnreferencedTombstones } from '../src/runtime/store/pi-gc.js'
import {
  collectReachableConversationIds,
  collectReclaimableTombstonedIds,
} from '../src/runtime/conversation-reachability.js'
import { createDiagnosticEmitter } from '../src/runtime/diagnostics.js'
import { openRuntime } from './helpers/runtime-fixture.js'

interface PiRowCounts {
  conversations: number
  entries: number
  tasks: number
  submissions: number
  documents: number
  documentRevisions: number
  recordIds: number
  artifacts: number
}

function inspectConversationRows(dbPath: string, conversationId: number): {
  counts: PiRowCounts
  tombstoned: boolean
  nextId: number
  autoVacuum: number
} {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const count = (sql: string, ...params: Array<number | string>): number =>
      Number((db.prepare(sql).get(...params) as { c: number } | undefined)?.c ?? 0)
    const docIds = (
      db
        .prepare(
          `SELECT id FROM pi_documents
           WHERE (scope_kind = 'conversation' AND owner_id = ?)
              OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))`,
        )
        .all(conversationId, conversationId) as Array<{ id: number }>
    ).map((r) => r.id)
    const taskIds = (
      db.prepare('SELECT id FROM pi_tasks WHERE conversation_id = ?').all(conversationId) as Array<{ id: number }>
    ).map((r) => r.id)
    const entryIds = (
      db.prepare('SELECT id FROM pi_entries WHERE conversation_id = ?').all(conversationId) as Array<{ id: number }>
    ).map((r) => r.id)
    const submissionIds = (
      db.prepare('SELECT id FROM pi_submissions WHERE conversation_id = ?').all(conversationId) as Array<{ id: number }>
    ).map((r) => r.id)
    const allIds = [conversationId, ...docIds, ...taskIds, ...entryIds, ...submissionIds]
    const recordIds =
      allIds.length === 0
        ? 0
        : count(`SELECT COUNT(*) AS c FROM pi_record_ids WHERE id IN (${allIds.map(() => '?').join(',')})`, ...allIds)
    const documentRevisions =
      docIds.length === 0
        ? 0
        : count(
            `SELECT COUNT(*) AS c FROM pi_document_revisions WHERE document_id IN (${docIds.map(() => '?').join(',')})`,
            ...docIds,
          )
    const nextId = Number(
      (db.prepare('SELECT next_id FROM pi_durable_metadata WHERE singleton = 1').get() as { next_id: string }).next_id,
    )
    const autoVacuum = Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum)
    const tombstoned = count('SELECT COUNT(*) AS c FROM helmx_tombstones WHERE id = ?', conversationId) > 0
    return {
      counts: {
        conversations: count('SELECT COUNT(*) AS c FROM pi_conversations WHERE id = ?', conversationId),
        entries: entryIds.length,
        tasks: taskIds.length,
        submissions: submissionIds.length,
        documents: docIds.length,
        documentRevisions,
        recordIds,
        artifacts: count('SELECT COUNT(*) AS c FROM helmx_artifacts WHERE conversation_id = ?', conversationId),
      },
      tombstoned,
      nextId,
      autoVacuum,
    }
  } finally {
    db.close()
  }
}

describe('boot-time pi_* tombstone GC & reachability', () => {
  it('shared reachability helpers walk chains beyond 32 hops without truncation and terminate on cycles', () => {
    const parents = new Map<number, number[]>()
    for (let id = 2; id <= 50; id += 1) {
      parents.set(id, [id - 1])
    }
    // Add a synthetic cycle on an unrelated component to verify cycle safety.
    parents.set(100, [101])
    parents.set(101, [100])

    const retained = collectReachableConversationIds([50, 100], (id) => parents.get(id) ?? [])
    assert.equal(retained.has(1), true, 'root at 49 hops must remain retained (no 32-hop cap)')
    assert.equal(retained.has(25), true)
    assert.equal(retained.has(101), true)

    const tombstoned = new Set<number>()
    for (let id = 1; id <= 49; id += 1) tombstoned.add(id)
    const reclaimable = collectReclaimableTombstonedIds(
      50,
      [49],
      (id) => parents.get(id) ?? [],
      (id) => tombstoned.has(id),
      new Set<number>(),
    )
    assert.equal(reclaimable.length, 49)
    assert.equal(reclaimable.includes(1), true)
  })

  it('purges all 7 pi_* tables + artifacts on reboot, keeps tombstones and next_id monotonic, short-circuits #1, and enables INCREMENTAL auto_vacuum', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'helmx-pi-gc-basic-'))
    const dbPath = join(dir, 'state.sqlite')
    try {
      const rt1 = await openRuntime(dir)
      let conv2Id = 0
      try {
        rt1.__faux.setResponses([
          fauxAssistantMessage('reply on root #1'),
          fauxAssistantMessage('reply on conv #2'),
        ])
        await rt1.conversations.submitInput(1, 'hello root')
        await rt1.conversations.waitForIdle(1)
        await rt1.artifacts.writeUploaded(1, {
          name: 'root.txt',
          bytes: Buffer.from('root artifact body'),
          mimeType: 'text/plain',
        })

        const conv2 = await rt1.conversations.createConversation({ title: 'conv-two' })
        conv2Id = conv2.id
        await rt1.conversations.submitInput(conv2Id, 'hello conv2')
        await rt1.conversations.waitForIdle(conv2Id)
        await rt1.artifacts.writeUploaded(conv2Id, {
          name: 'two.txt',
          bytes: Buffer.from('conv2 artifact body'),
          mimeType: 'text/plain',
        })

        await rt1.conversations.deleteConversation(1)
        await rt1.conversations.deleteConversation(conv2Id)
      } finally {
        await rt1.close()
      }

      const beforeReboot1 = inspectConversationRows(dbPath, 1)
      const beforeReboot2 = inspectConversationRows(dbPath, conv2Id)
      assert.equal(beforeReboot1.autoVacuum, 2, 'brand-new state.sqlite must persist auto_vacuum = INCREMENTAL (2)')
      assert.equal(beforeReboot1.tombstoned, true)
      assert.ok(beforeReboot1.counts.entries > 0, 'before reboot pi_entries still exist')
      assert.ok(beforeReboot2.counts.entries > 0)
      const nextIdBefore = beforeReboot2.nextId

      // Reopen triggers boot-time GC before Harness.open() and skips rebuilding #1 via ensureInitialConversation short-circuit.
      const rt2 = await openRuntime(dir)
      try {
        assert.equal(rt2.conversations.listConversations().length, 0, '#1 must never resurrect after physical GC')
        const conv3 = await rt2.conversations.createConversation({ title: 'after-gc' })
        assert.ok(conv3.id >= nextIdBefore, 'newly minted conversation IDs must remain strictly monotonic')
      } finally {
        await rt2.close()
      }

      const after1 = inspectConversationRows(dbPath, 1)
      const after2 = inspectConversationRows(dbPath, conv2Id)
      const zeroCounts: PiRowCounts = {
        conversations: 0,
        entries: 0,
        tasks: 0,
        submissions: 0,
        documents: 0,
        documentRevisions: 0,
        recordIds: 0,
        artifacts: 0,
      }
      assert.deepEqual(after1.counts, zeroCounts, 'all 7 pi_* tables + helmx_artifacts for #1 must be purged')
      assert.deepEqual(after2.counts, zeroCounts, 'all 7 pi_* tables + helmx_artifacts for #2 must be purged')
      assert.equal(after1.tombstoned, true, 'helmx_tombstones row for #1 stays permanently monotonic')
      assert.equal(after2.tombstoned, true, 'helmx_tombstones row for #2 stays permanently monotonic')
      assert.ok(after1.nextId >= nextIdBefore, 'pi_durable_metadata.next_id must never decrease')
      assert.equal(existsSync(join(dir, 'artifacts', '1')), false)
      assert.equal(existsSync(join(dir, 'artifacts', String(conv2Id))), false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('protects multi-hop forked ancestors and unmirrored crash-window forks, then purges full chain + residual disk artifacts once unreferenced', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'helmx-pi-gc-fork-'))
    const dbPath = join(dir, 'state.sqlite')
    try {
      let idA = 0
      let idB = 0
      let idC = 0
      const rt1 = await openRuntime(dir)
      try {
        rt1.__faux.setResponses([
          fauxAssistantMessage('ancestor A secret answer'),
          fauxAssistantMessage('middle hop B answer'),
          fauxAssistantMessage('leaf C answer'),
        ])
        const convA = await rt1.conversations.createConversation({ title: 'A' })
        idA = convA.id
        await rt1.conversations.submitInput(idA, 'prompt A')
        await rt1.conversations.waitForIdle(idA)
        await rt1.artifacts.writeUploaded(idA, {
          name: 'a-note.txt',
          bytes: Buffer.from('shared ancestor artifact'),
          mimeType: 'text/plain',
        })

        const convB = await rt1.conversations.forkConversation(idA)
        idB = convB.id
        await rt1.conversations.submitInput(idB, 'prompt B')
        await rt1.conversations.waitForIdle(idB)

        const convC = await rt1.conversations.forkConversation(idB)
        idC = convC.id
        await rt1.conversations.submitInput(idC, 'prompt C')
        await rt1.conversations.waitForIdle(idC)

        // Delete A and B while leaf C stays alive.
        await rt1.conversations.deleteConversation(idA)
        await rt1.conversations.deleteConversation(idB)
      } finally {
        await rt1.close()
      }

      // Reboot 1: A and B MUST remain intact because C transitively references B -> A.
      const rt2 = await openRuntime(dir)
      try {
        const detailC = await rt2.conversations.getConversationDetail(idC, { limit: 100 })
        const texts = JSON.stringify(detailC.entries)
        assert.match(texts, /ancestor A secret answer/, 'leaf fork C must still read tombstoned ancestor A entries after reboot')
        assert.match(texts, /middle hop B answer/, 'leaf fork C must still read tombstoned middle hop B entries after reboot')

        const snapA = inspectConversationRows(dbPath, idA)
        const snapB = inspectConversationRows(dbPath, idB)
        assert.equal(snapA.counts.conversations, 1)
        assert.ok(snapA.counts.entries > 0)
        assert.equal(snapA.counts.artifacts, 1)
        assert.equal(snapB.counts.conversations, 1)
        assert.ok(snapB.counts.entries > 0)

        // Delete leaf C now so the entire chain becomes unreferenced.
        await rt2.conversations.deleteConversation(idC)
      } finally {
        await rt2.close()
      }

      // Simulate a crash-window unmirrored fork D in pi_conversations referencing A (absent from helmx_conversations and helmx_tombstones).
      const idD = 999_001
      {
        const rawDb = new DatabaseSync(dbPath)
        try {
          rawDb
            .prepare('INSERT INTO pi_record_ids (id, record_type) VALUES (?, ?)')
            .run(idD, 'conversation')
          rawDb
            .prepare(
              'INSERT INTO pi_conversations (id, owner_conversation_id, owner_task_id, record) VALUES (?, NULL, NULL, ?)',
            )
            .run(idD, JSON.stringify({ id: idD, parent: { conversationId: idA, at: 1 }, ownership: { kind: 'ownerless' } }))
        } finally {
          rawDb.close()
        }
      }

      // Run direct boot GC check: A must stay protected by unmirrored D, while B and C are purged.
      {
        const database = await openHelmxDatabase(dir)
        try {
          const gcRes = await purgeUnreferencedTombstones({ db: database.db, dataDir: dir })
          assert.equal(gcRes.purgedConversationIds.includes(idB), true)
          assert.equal(gcRes.purgedConversationIds.includes(idC), true)
          assert.equal(gcRes.retainedTombstoneIds.includes(idA), true, 'unmirrored pi_conversations fork D must protect ancestor A')
        } finally {
          await database.close()
        }
      }

      // Remove synthetic unmirrored D and plant a residual disk artifact dir for A to test crash-safe disk + DB cleanup.
      const residualArtifactDir = join(dir, 'artifacts', String(idA))
      await mkdir(residualArtifactDir, { recursive: true })
      await writeFile(join(residualArtifactDir, 'stale.txt'), 'residual')
      {
        const rawDb = new DatabaseSync(dbPath)
        try {
          rawDb.prepare('DELETE FROM pi_conversations WHERE id = ?').run(idD)
          rawDb.prepare('DELETE FROM pi_record_ids WHERE id = ?').run(idD)
        } finally {
          rawDb.close()
        }
      }

      // Final reboot: A is now unreferenced and its pi_* rows + residual artifact dir must all be purged.
      const rt3 = await openRuntime(dir)
      try {
        assert.equal(rt3.conversations.listConversations().some((c) => c.id === idA || c.id === idB || c.id === idC), false)
      } finally {
        await rt3.close()
      }

      assert.equal(inspectConversationRows(dbPath, idA).counts.conversations, 0)
      assert.equal(inspectConversationRows(dbPath, idA).counts.entries, 0)
      assert.equal(inspectConversationRows(dbPath, idA).counts.recordIds, 0)
      assert.equal(inspectConversationRows(dbPath, idA).counts.artifacts, 0)
      assert.equal(existsSync(residualArtifactDir), false, 'residual disk artifact directory must be removed during boot GC')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('schema guard fails safe with diagnostic warning on unknown pi_* table or schema version mismatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'helmx-pi-gc-guard-'))
    const dbPath = join(dir, 'state.sqlite')
    try {
      const rt = await openRuntime(dir)
      try {
        rt.__faux.setResponses([fauxAssistantMessage('hello')])
        await rt.conversations.submitInput(1, 'hi')
        await rt.conversations.waitForIdle(1)
        await rt.conversations.deleteConversation(1)
      } finally {
        await rt.close()
      }

      // 1) Inject an unknown pi_* table: GC must refuse to delete and emit a warning diagnostic.
      {
        const rawDb = new DatabaseSync(dbPath)
        try {
          rawDb.exec('CREATE TABLE pi_future_blobs (id INTEGER PRIMARY KEY)')
        } finally {
          rawDb.close()
        }
      }

      const warnings: string[] = []
      const emitDiagnostic = createDiagnosticEmitter({
        sink: (entry) => {
          if (entry.level === 'warn') warnings.push(entry.message)
        },
      })

      {
        const database = await openHelmxDatabase(dir)
        try {
          const res = await purgeUnreferencedTombstones({ db: database.db, dataDir: dir, emitDiagnostic })
          assert.equal(res.skippedReason, 'schema_mismatch')
          assert.deepEqual(res.purgedConversationIds, [])
          assert.equal(warnings.length, 1)
          assert.match(warnings[0]!, /pi_future_blobs/)
        } finally {
          await database.close()
        }
      }
      assert.equal(inspectConversationRows(dbPath, 1).counts.conversations, 1, 'schema guard must preserve rows when skipped')

      // 2) Drop extra table, bump pi_durable_schema version to 99: GC must still refuse safely.
      {
        const rawDb = new DatabaseSync(dbPath)
        try {
          rawDb.exec('DROP TABLE pi_future_blobs')
          rawDb.exec('UPDATE pi_durable_schema SET version = 99 WHERE singleton = 1')
        } finally {
          rawDb.close()
        }
      }
      {
        const db = await openNodeSqliteDatabase(dbPath)
        try {
          const res = await purgeUnreferencedTombstones({ db, dataDir: dir, emitDiagnostic })
          assert.equal(res.skippedReason, 'schema_mismatch')
          assert.equal(warnings.length, 2)
          assert.match(warnings[1]!, /version mismatch/)
        } finally {
          await db.close()
        }
      }
      assert.equal(inspectConversationRows(dbPath, 1).counts.conversations, 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
