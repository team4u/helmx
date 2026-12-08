/**
 * Boot-time physical GC for tombstoned conversations (`pi_*` durable rows + residual artifacts).
 *
 * Architectural boundary:
 * - This module is the ONLY place in `@helmx/kernel` permitted to DELETE from `@earendil-works/pi-durable`
 *   `pi_*` tables (strictly whole-conversation physical deletion of unreferenced tombstones; never INSERT/UPDATE
 *   and never mutates `pi_durable_metadata`).
 * - Runs strictly BEFORE `Harness.open()` so pi-durable has zero in-memory caches (`CachedStorage`,
 *   `ConversationTails`, deferred `#holds`, or `TaskScheduler` live state).
 * - Preserves `helmx_tombstones` rows permanently so `store.isDeleted(id)` stays monotonic across restarts;
 *   only tombstones that still have rows in `pi_conversations` or `helmx_artifacts` are examined on boot.
 */

import { rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { NodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { collectReachableConversationIds } from '../conversation-reachability.js'
import type { KernelDiagnosticEmitter } from '../diagnostics.js'

/** Expected `@earendil-works/pi-durable` SQLite schema version (`pi_durable_schema`). */
export const EXPECTED_PI_SCHEMA_VERSION = 3

/** Exact whitelist of known `pi_%` tables for schema version 3. */
export const EXPECTED_PI_TABLES = new Set<string>([
  'pi_durable_schema',
  'pi_durable_metadata',
  'pi_record_ids',
  'pi_conversations',
  'pi_entries',
  'pi_tasks',
  'pi_submissions',
  'pi_documents',
  'pi_document_revisions',
])

/** Conversations purged per SQLite transaction to bound lock hold and WAL spikes. */
const PURGE_BATCH_SIZE = 50
/** Bounded page count returned to the OS per boot via `PRAGMA incremental_vacuum(N)` (~256 MiB at 4 KiB pages). */
const INCREMENTAL_VACUUM_PAGE_BUDGET = 65_536
/** Minimum freelist pages (~4 MiB) before triggering one-time legacy `NONE -> INCREMENTAL` VACUUM upgrade. */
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

function asPositiveSafeInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const num = Number(value)
    return Number.isSafeInteger(num) && num > 0 ? num : undefined
  }
  return undefined
}

async function verifyPiSchema(
  db: NodeSqliteDatabase,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const tableRows = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pi_%' ORDER BY name ASC",
  )
  const actualTables = new Set(tableRows.map((row) => row.name))
  const missing: string[] = []
  const unexpected: string[] = []
  for (const name of EXPECTED_PI_TABLES) {
    if (!actualTables.has(name)) missing.push(name)
  }
  for (const name of actualTables) {
    if (!EXPECTED_PI_TABLES.has(name)) unexpected.push(name)
  }
  if (missing.length > 0 || unexpected.length > 0) {
    return {
      ok: false,
      detail: `pi_* table set mismatch (missing=[${missing.join(',')}], unexpected=[${unexpected.join(',')}])`,
    }
  }
  const verRow = await db.get<{ version: number | null }>('SELECT MAX(version) AS version FROM pi_durable_schema')
  if (verRow?.version !== EXPECTED_PI_SCHEMA_VERSION) {
    return {
      ok: false,
      detail: `pi_durable_schema version mismatch (expected=${EXPECTED_PI_SCHEMA_VERSION}, actual=${String(verRow?.version ?? null)})`,
    }
  }
  return { ok: true }
}

async function removeConversationArtifactDir(dataDir: string, conversationId: number): Promise<void> {
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0) return
  const artifactsRoot = resolve(dataDir, 'artifacts')
  const targetDir = resolve(join(artifactsRoot, String(conversationId)))
  if (!targetDir.startsWith(artifactsRoot + sep)) return
  await rm(targetDir, { recursive: true, force: true })
}

async function deleteConversationPiRowsInTx(
  tx: Parameters<Parameters<NodeSqliteDatabase['transaction']>[0]>[0],
  conversationId: number,
): Promise<void> {
  // Strict bottom-up deletion order: leaf lookups (`pi_record_ids`, `pi_document_revisions`) must run
  // BEFORE deleting their owning rows (`pi_entries`, `pi_submissions`, `pi_documents`, `pi_tasks`),
  // otherwise subqueries return empty sets and leave permanent orphan rows.
  await tx.run(
    'DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_entries WHERE conversation_id = ?)',
    conversationId,
  )
  await tx.run(
    'DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_submissions WHERE conversation_id = ?)',
    conversationId,
  )
  await tx.run(
    `DELETE FROM pi_document_revisions WHERE document_id IN (
       SELECT id FROM pi_documents
       WHERE (scope_kind = 'conversation' AND owner_id = ?)
          OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))
     )`,
    conversationId,
    conversationId,
  )
  await tx.run(
    `DELETE FROM pi_record_ids WHERE id IN (
       SELECT id FROM pi_documents
       WHERE (scope_kind = 'conversation' AND owner_id = ?)
          OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))
     )`,
    conversationId,
    conversationId,
  )
  await tx.run(
    `DELETE FROM pi_documents
     WHERE (scope_kind = 'conversation' AND owner_id = ?)
        OR (scope_kind = 'task' AND owner_id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?))`,
    conversationId,
    conversationId,
  )
  await tx.run(
    'DELETE FROM pi_record_ids WHERE id IN (SELECT id FROM pi_tasks WHERE conversation_id = ?)',
    conversationId,
  )
  await tx.run('DELETE FROM pi_tasks WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_entries WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_submissions WHERE conversation_id = ?', conversationId)
  await tx.run('DELETE FROM pi_record_ids WHERE id = ?', conversationId)
  await tx.run('DELETE FROM pi_conversations WHERE id = ?', conversationId)
  await tx.run('DELETE FROM helmx_artifacts WHERE conversation_id = ?', conversationId)
}

async function reclaimSqliteFreelist(db: NodeSqliteDatabase): Promise<'incremental' | 'full_upgrade' | 'none'> {
  const freelistRow = await db.get<{ freelist_count: number }>('PRAGMA freelist_count')
  const freelist = freelistRow?.freelist_count ?? 0
  if (freelist <= 0) return 'none'

  const modeRow = await db.get<{ auto_vacuum: number }>('PRAGMA auto_vacuum')
  if (modeRow?.auto_vacuum === 2) {
    await db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGE_BUDGET})`)
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return 'incremental'
  }

  // Existing pre-INCREMENTAL DB with substantial reclaimed freelist: one-time safe boot upgrade to INCREMENTAL.
  if (freelist >= LEGACY_VACUUM_FREELIST_THRESHOLD) {
    await db.exec('PRAGMA auto_vacuum = INCREMENTAL')
    await db.exec('VACUUM')
    await db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return 'full_upgrade'
  }
  return 'none'
}

/**
 * Physically purge unreferenced tombstoned conversations before `Harness.open()`.
 * Safe on crash at any point: disk artifact dirs are removed idempotently BEFORE committing SQLite deletions.
 */
export async function purgeUnreferencedTombstones(
  options: PurgeTombstonedPiDataOptions,
): Promise<PurgeTombstonedPiDataResult> {
  const { db, dataDir, emitDiagnostic } = options

  const candidateRows = await db.all<{ id: number }>(
    `SELECT t.id
     FROM helmx_tombstones t
     WHERE EXISTS (SELECT 1 FROM pi_conversations c WHERE c.id = t.id)
        OR EXISTS (SELECT 1 FROM helmx_artifacts a WHERE a.conversation_id = t.id)
     ORDER BY t.id ASC`,
  )
  if (candidateRows.length === 0) {
    return {
      purgedConversationIds: [],
      retainedTombstoneIds: [],
      skippedReason: 'no_candidates',
      vacuumedMode: 'none',
    }
  }

  const schemaCheck = await verifyPiSchema(db)
  if (!schemaCheck.ok) {
    emitDiagnostic?.({
      level: 'warn',
      source: 'store.pi-gc',
      message: `Skipping boot pi_* tombstone GC due to schema guard: ${schemaCheck.detail}`,
    })
    return {
      purgedConversationIds: [],
      retainedTombstoneIds: candidateRows.map((row) => row.id),
      skippedReason: 'schema_mismatch',
      vacuumedMode: 'none',
    }
  }

  const tombstoneRows = await db.all<{ id: number }>('SELECT id FROM helmx_tombstones')
  const tombstoned = new Set<number>(tombstoneRows.map((row) => row.id))

  const piConvRows = await db.all<{
    id: number
    owner_conversation_id: number | null
    fork_parent_id: unknown
  }>(
    `SELECT
       id,
       owner_conversation_id,
       json_extract(record, '$.parent.conversationId') AS fork_parent_id
     FROM pi_conversations`,
  )
  const helmxConvRows = await db.all<{
    id: number
    parent_conversation_id: number | null
  }>('SELECT id, parent_conversation_id FROM helmx_conversations')

  // Live roots MUST include every non-tombstoned row in BOTH `pi_conversations` and `helmx_conversations`
  // so an unmirrored fork written right before a crash still protects its tombstoned ancestor chain.
  const roots = new Set<number>()
  const parentsByConv = new Map<number, number[]>()
  const addParentEdge = (childId: number, parentRaw: unknown): void => {
    const parentId = asPositiveSafeInt(parentRaw)
    if (parentId === undefined) return
    const list = parentsByConv.get(childId)
    if (list === undefined) parentsByConv.set(childId, [parentId])
    else if (!list.includes(parentId)) list.push(parentId)
  }

  for (const row of piConvRows) {
    if (!tombstoned.has(row.id)) roots.add(row.id)
    addParentEdge(row.id, row.fork_parent_id)
    addParentEdge(row.id, row.owner_conversation_id)
  }
  for (const row of helmxConvRows) {
    if (!tombstoned.has(row.id)) roots.add(row.id)
    addParentEdge(row.id, row.parent_conversation_id)
  }

  const retained = collectReachableConversationIds(roots, (id) => parentsByConv.get(id) ?? [])

  const reclaimable: number[] = []
  const retainedTombstoneIds: number[] = []
  for (const row of candidateRows) {
    if (retained.has(row.id)) retainedTombstoneIds.push(row.id)
    else reclaimable.push(row.id)
  }

  if (reclaimable.length === 0) {
    return {
      purgedConversationIds: [],
      retainedTombstoneIds,
      vacuumedMode: 'none',
    }
  }

  for (let start = 0; start < reclaimable.length; start += PURGE_BATCH_SIZE) {
    const batch = reclaimable.slice(start, start + PURGE_BATCH_SIZE)
    // Crash-safe order: delete on-disk artifact dirs idempotently BEFORE committing SQLite row deletions.
    for (const id of batch) {
      await removeConversationArtifactDir(dataDir, id)
    }
    await db.transaction(async (tx) => {
      for (const id of batch) {
        await deleteConversationPiRowsInTx(tx, id)
      }
    })
  }

  const vacuumedMode = await reclaimSqliteFreelist(db)
  return {
    purgedConversationIds: reclaimable,
    retainedTombstoneIds,
    vacuumedMode,
  }
}
