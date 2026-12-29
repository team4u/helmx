import { rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { NodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { collectReachableConversationIds } from '../conversation-reachability.js'
import type { KernelDiagnosticEmitter } from '../diagnostics.js'

export const EXPECTED_PI_SCHEMA_VERSION = 3
export const EXPECTED_PI_TABLES = new Set<string>([
  'pi_durable_schema', 'pi_durable_metadata', 'pi_record_ids', 'pi_conversations',
  'pi_entries', 'pi_tasks', 'pi_submissions', 'pi_documents', 'pi_document_revisions',
])

const PURGE_BATCH_SIZE = 50
const INCREMENTAL_VACUUM_PAGE_BUDGET = 65_536
const LEGACY_VACUUM_FREELIST_THRESHOLD = 1_024

export interface PurgeTombstonedPiDataOptions {
  readonly db: NodeSqliteDatabase
  readonly dataDir: string
  readonly emitDiagnostic?: KernelDiagnosticEmitter
}
export interface PurgeTombstonedPiDataResult {
  readonly purgedConversationIds: number[]
  readonly retainedTombstoneIds: number[]
  readonly skippedReason?: 'no_candidates' | 'schema_mismatch'
  readonly vacuumedMode?: 'incremental' | 'full_upgrade' | 'none'
}

function asPositiveSafeInt(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v > 0 ? v : undefined
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v)) { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : undefined }
  return undefined
}

async function verifyPiSchema(db: NodeSqliteDatabase): Promise<{ ok: true } | { ok: false; detail: string }> {
  const actual = new Set((await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi_%' ORDER BY name ASC")).map((r) => r.name))
  const missing = [...EXPECTED_PI_TABLES].filter((n) => !actual.has(n))
  const unexpected = [...actual].filter((n) => !EXPECTED_PI_TABLES.has(n))
  if (missing.length > 0 || unexpected.length > 0) {
    return { ok: false, detail: `pi_* table set mismatch (missing=[${missing.join(',')}], unexpected=[${unexpected.join(',')}])` }
  }
  const ver = (await db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM pi_durable_schema'))?.version
  if (ver !== EXPECTED_PI_SCHEMA_VERSION) {
    return { ok: false, detail: `pi_durable_schema version mismatch (expected=${EXPECTED_PI_SCHEMA_VERSION}, actual=${String(ver ?? null)})` }
  }
  return { ok: true }
}

const OWNED_DOCS_WHERE = "(scope_kind = 'conversation' AND owner_id = ?) OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))"

async function deleteConversationPiRowsInTx(
  tx: Parameters<Parameters<NodeSqliteDatabase['transaction']>[0]>[0], conversationId: number,
): Promise<void> {
  await tx.run('DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_entries WHERE conversation_id = ?)', conversationId)
  await tx.run('DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_submissions WHERE conversation_id = ?)', conversationId)
  await tx.run(`DELETE FROM pi_document_revisions WHERE document_id IN (SELECT id FROM pi_documents WHERE ${OWNED_DOCS_WHERE})`, conversationId, conversationId)
  await tx.run(`DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_documents WHERE ${OWNED_DOCS_WHERE})`, conversationId, conversationId)
  await tx.run(`DELETE FROM pi_documents WHERE ${OWNED_DOCS_WHERE}`, conversationId, conversationId)
  await tx.run('DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?)', conversationId)
  await tx.run('DELETE FROM pi_tasks WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_entries WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_submissions WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_record_ids WHERE id = ?', conversationId)
  await tx.run('DELETE FROM pi_conversations WHERE id = ?', conversationId)
  await tx.run('DELETE FROM helmx_artifacts WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM helmx_tombstone_parents WHERE id = ?', conversationId)
}

export async function purgeUnreferencedTombstones(options: PurgeTombstonedPiDataOptions): Promise<PurgeTombstonedPiDataResult> {
  const { db, dataDir, emitDiagnostic } = options
  const candidateRows = await db.all<{ id: number }>(
    `SELECT t.id FROM helmx_tombstones t WHERE EXISTS (SELECT 1 FROM pi_conversations c WHERE c.id = t.id)
      OR EXISTS (SELECT 1 FROM helmx_artifacts a WHERE a.conversation_id = t.id)
      OR EXISTS (SELECT 1 FROM helmx_tombstone_parents p WHERE p.id = t.id) ORDER BY t.id ASC`,
  )
  if (candidateRows.length === 0) return { purgedConversationIds: [], retainedTombstoneIds: [], skippedReason: 'no_candidates', vacuumedMode: 'none' }

  const schemaCheck = await verifyPiSchema(db)
  if (!schemaCheck.ok) {
    emitDiagnostic?.({ level: 'warn', source: 'store.pi-gc', message: `Skipping boot pi_* tombstone GC due to schema guard: ${schemaCheck.detail}` })
    return { purgedConversationIds: [], retainedTombstoneIds: candidateRows.map((r) => r.id), skippedReason: 'schema_mismatch', vacuumedMode: 'none' }
  }

  const tombstoned = new Set((await db.all<{ id: number }>('SELECT id FROM helmx_tombstones')).map((r) => r.id))
  const piConvRows = await db.all<{ id: number; owner_conversation_id: number | null; fork_parent_id: unknown }>(
    "SELECT id, owner_conversation_id, json_extract(record, '$.parent.conversationId') AS fork_parent_id FROM pi_conversations",
  )
  const helmxConvRows = await db.all<{ id: number; parent_conversation_id: number | null }>(
    `SELECT id, parent_conversation_id FROM helmx_conversations
     UNION ALL SELECT id, parent_conversation_id FROM helmx_tombstone_parents`,
  )

  const roots = new Set<number>()
  const parentsByConv = new Map<number, number[]>()
  const addParentEdge = (childId: number, parentRaw: unknown): void => {
    const pid = asPositiveSafeInt(parentRaw)
    if (pid === undefined) return
    const list = parentsByConv.get(childId)
    if (!list) parentsByConv.set(childId, [pid])
    else if (!list.includes(pid)) list.push(pid)
  }
  for (const r of piConvRows) { if (!tombstoned.has(r.id)) roots.add(r.id); addParentEdge(r.id, r.fork_parent_id); addParentEdge(r.id, r.owner_conversation_id) }
  for (const r of helmxConvRows) { if (!tombstoned.has(r.id)) roots.add(r.id); addParentEdge(r.id, r.parent_conversation_id) }

  const retained = collectReachableConversationIds(roots, (id) => parentsByConv.get(id) ?? [])
  const reclaimable: number[] = [], retainedTombstoneIds: number[] = []
  for (const r of candidateRows) (retained.has(r.id) ? retainedTombstoneIds : reclaimable).push(r.id)
  if (reclaimable.length === 0) return { purgedConversationIds: [], retainedTombstoneIds, vacuumedMode: 'none' }

  const artifactsRoot = resolve(dataDir, 'artifacts')
  for (let start = 0; start < reclaimable.length; start += PURGE_BATCH_SIZE) {
    const batch = reclaimable.slice(start, start + PURGE_BATCH_SIZE)
    for (const id of batch) {
      if (Number.isSafeInteger(id) && id > 0) {
        const target = resolve(join(artifactsRoot, String(id)))
        if (target.startsWith(artifactsRoot + sep)) await rm(target, { recursive: true, force: true })
      }
    }
    await db.transaction(async (tx) => { for (const id of batch) await deleteConversationPiRowsInTx(tx, id) })
  }

  let vacuumedMode: 'incremental' | 'full_upgrade' | 'none' = 'none'
  const freelist = (await db.get<{ freelist_count: number }>('PRAGMA freelist_count'))?.freelist_count ?? 0
  if (freelist > 0) {
    const autoVacuum = (await db.get<{ auto_vacuum: number }>('PRAGMA auto_vacuum'))?.auto_vacuum
    if (autoVacuum === 2) {
      await db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGE_BUDGET})`)
      await db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      vacuumedMode = 'incremental'
    } else if (freelist >= LEGACY_VACUUM_FREELIST_THRESHOLD) {
      await db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      await db.exec('VACUUM')
      await db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      vacuumedMode = 'full_upgrade'
    }
  }
  return { purgedConversationIds: reclaimable, retainedTombstoneIds, vacuumedMode }
}
