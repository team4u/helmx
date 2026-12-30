/**
 * Single unified `state.sqlite`: pi-durable (`pi_` prefix) + helmx-owned tables + FTS5 derived index,
 * sharing one `NodeSqliteDatabase` serialized connection (`WAL`, `synchronous=NORMAL`, `busy_timeout=5s`).
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { SqliteDatabase, SqliteExecutor } from '@earendil-works/chord/sqlite'
import { NodeSqliteDatabase } from '@earendil-works/chord/sqlite/node'
import { SqliteStorage, type SqliteStorage as SqliteStorageT } from '@earendil-works/pi-durable/storage/sqlite'

class HelmxSqliteConnection extends NodeSqliteDatabase {
  /** Stream one statement's snapshot through the same queue as SDK and mirror transactions. */
  readRows<Row extends SQLOutputValue[]>(sql: string, visit: (row: Row) => void): Promise<void> {
    return this.runOperation(() => {
      const statement = this.database.prepare(sql)
      statement.setReturnArrays(true)
      for (const row of statement.iterate()) visit(row as unknown as Row)
    })
  }
}

export interface HelmxDatabase {
  storage: SqliteStorageT
  db: HelmxSqliteConnection
  close(): Promise<void>
}

// Internal reports and interrupted quiet responses are excluded from the derived index.
export const FTS_SCHEMA_VERSION = 5
export const FTS_SCHEMA_VERSION_KEY = 'fts_schema_version'

const HELMX_SCHEMA = `
CREATE TABLE IF NOT EXISTS helmx_conversations (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '', profile_id TEXT NOT NULL DEFAULT 'default',
  tags TEXT NOT NULL DEFAULT '[]', parent_conversation_id INTEGER, parent_tool_call_id TEXT,
  owned_by TEXT NOT NULL DEFAULT 'human', node_id TEXT NOT NULL DEFAULT 'local', cwd TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '', model_override TEXT, thinking_level TEXT NOT NULL DEFAULT '',
  thinking_level_override TEXT, unread INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
  state_change_seq INTEGER NOT NULL DEFAULT 1, completion_seq INTEGER NOT NULL DEFAULT 0,
  run_duration_ms INTEGER NOT NULL DEFAULT 0, run_started_at INTEGER, failure_ack_task_id INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  touched_at INTEGER NOT NULL, touch_through INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS helmx_conversation_requests (
  request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, input_id TEXT NOT NULL,
  conversation_id INTEGER, result_json TEXT
);
CREATE INDEX IF NOT EXISTS helmx_conversation_requests_conv ON helmx_conversation_requests (conversation_id);
CREATE TABLE IF NOT EXISTS helmx_asks (
  id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, owner_plugin_id TEXT, spec TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', result TEXT, expected_state_seq INTEGER,
  created_at INTEGER NOT NULL, settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS helmx_asks_conv ON helmx_asks (conversation_id);
CREATE TABLE IF NOT EXISTS helmx_fts_map (
  conversation_id INTEGER NOT NULL, entry_id INTEGER NOT NULL, fts_rowid INTEGER NOT NULL UNIQUE,
  PRIMARY KEY (conversation_id, entry_id)
);
CREATE TABLE IF NOT EXISTS helmx_artifacts (
  id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  path TEXT NOT NULL, mime_type TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS helmx_artifacts_conv ON helmx_artifacts (conversation_id);
CREATE TABLE IF NOT EXISTS helmx_plugin_docs (
  plugin_id TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, name)
);
CREATE TABLE IF NOT EXISTS helmx_plugin_session_docs (
  plugin_id TEXT NOT NULL, name TEXT NOT NULL, conversation_id INTEGER NOT NULL, value TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, name, conversation_id)
);
CREATE INDEX IF NOT EXISTS helmx_plugin_session_docs_conv ON helmx_plugin_session_docs (conversation_id);
CREATE TABLE IF NOT EXISTS helmx_plugin_kv (
  plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, namespace, key)
);
CREATE TABLE IF NOT EXISTS helmx_seq (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS helmx_tombstones (id INTEGER PRIMARY KEY, deleted_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS helmx_tombstone_parents (
  id INTEGER PRIMARY KEY REFERENCES helmx_tombstones(id), parent_conversation_id INTEGER NOT NULL
);
`

const FTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS helmx_fts_map (
  conversation_id INTEGER NOT NULL, entry_id INTEGER NOT NULL, fts_rowid INTEGER NOT NULL UNIQUE,
  PRIMARY KEY (conversation_id, entry_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS helmx_conversation_fts USING fts5(
  conversation_id UNINDEXED, entry_id UNINDEXED, title, body, tokenize='trigram'
);
`

async function inspectFtsState(exec: SqliteExecutor) {
  const existingFts = await exec.get<{ sql: string | null }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'helmx_conversation_fts'")
  const verRow = await exec.get<{ value: number }>('SELECT value FROM helmx_seq WHERE key = ?', FTS_SCHEMA_VERSION_KEY)
  const cols = await exec.all<{ name: string; type: string; notnull: number }>("PRAGMA table_info('helmx_fts_map')")
  const entryCol = cols.find((c) => c.name === 'entry_id')
  const hasIntMap = entryCol !== undefined && entryCol.type.toUpperCase() === 'INTEGER' && entryCol.notnull === 1
  const current = existingFts !== undefined && hasIntMap && (verRow?.value === FTS_SCHEMA_VERSION || verRow?.value === 0)
  return { existingFts, verRow, hasIntMap, current }
}

async function ensureFtsSchema(db: NodeSqliteDatabase, hasPiHistory: () => Promise<boolean>): Promise<void> {
  if ((await inspectFtsState(db)).current) return
  const piHistoryPresent = await hasPiHistory()
  await db.transaction(async (tx) => {
    const state = await inspectFtsState(tx)
    if (state.current) return
    await tx.exec('DROP TABLE IF EXISTS helmx_conversation_fts')
    await tx.exec('DROP TABLE IF EXISTS helmx_fts_map')
    await tx.exec(FTS_SCHEMA)
    const hasConvs = await tx.get<{ present: number }>('SELECT 1 AS present FROM helmx_conversations LIMIT 1')
    const isBrandNewEmpty =
      state.existingFts === undefined &&
      state.hasIntMap &&
      !(state.verRow !== undefined && state.verRow.value !== FTS_SCHEMA_VERSION) &&
      !piHistoryPresent &&
      hasConvs === undefined
    await tx.run(
      'INSERT INTO helmx_seq (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      FTS_SCHEMA_VERSION_KEY,
      isBrandNewEmpty ? FTS_SCHEMA_VERSION : 0,
    )
  })
}

export async function openHelmxDatabase(dataDir: string, encryptedDocWrites?: () => Promise<void> | undefined): Promise<HelmxDatabase> {
  await mkdir(dataDir, { recursive: true })
  const db = new HelmxSqliteConnection(new DatabaseSync(join(dataDir, 'state.sqlite'), { timeout: 5000 }))
  const storageDb: SqliteDatabase = {
    exec: (sql) => db.exec(sql),
    run: (sql, ...params) => db.run(sql, ...params),
    runCounted: (sql, ...params) => db.runCounted(sql, ...params),
    get: (sql, ...params) => db.get(sql, ...params),
    all: (sql, ...params) => db.all(sql, ...params),
    transaction: (callback) => {
      // A transcript can reference a newly encrypted value; its commit must follow the corresponding mirror write.
      const pending = encryptedDocWrites?.()
      return pending ? pending.then(() => db.transaction(callback)) : db.transaction(callback)
    },
    close: async () => {},
  }
  let storage: SqliteStorageT
  try {
    await db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000')
    const autoVacuumRow = await db.get<{ auto_vacuum: number }>('PRAGMA auto_vacuum')
    if (autoVacuumRow?.auto_vacuum !== 2 && (await db.get<{ present: number }>('SELECT 1 AS present FROM sqlite_master LIMIT 1')) === undefined) {
      await db.exec('PRAGMA auto_vacuum = INCREMENTAL')
      await db.exec('VACUUM')
    }
    storage = await SqliteStorage.open(storageDb, { prefix: 'pi_' })
    await db.exec(HELMX_SCHEMA)
    await ensureFtsSchema(db, async () => (await storage.scanConversations({}, 1, undefined, BACKGROUND_CONTEXT)).items.length > 0)
  } catch (error) {
    await db.close().catch(() => {})
    throw error
  }
  let closed = false
  return {
    storage,
    db,
    async close() {
      if (closed) return
      closed = true
      await storage.close(BACKGROUND_CONTEXT)
      await db.close()
    },
  }
}
