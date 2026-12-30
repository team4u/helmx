import type { ResourceDelegation } from '@helmx/protocol'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, opendirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { errorMessageOf } from '../shared-helpers.js'
import { createBoardStorage } from './board-storage.js'
import { createGroupCatalog } from './group-catalog.js'
import { swarmError, type BoardPost, type CollabGroupRecord } from './contracts.js'

// Stored columns keep indexed identities tied to their payload, including on updates.
const schema = `
  CREATE TABLE store_identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL, group_count INTEGER NOT NULL CHECK(group_count >= 0)
  ) STRICT;
  CREATE TABLE groups (
    id TEXT PRIMARY KEY, json TEXT NOT NULL CHECK(json_extract(json, '$.id') IS id),
    coordinator INTEGER AS (json_extract(json, '$.coordinatorConversationId')) STORED NOT NULL,
    status TEXT AS (json_extract(json, '$.status')) STORED NOT NULL CHECK(status IN ('active','closed')),
    created INTEGER AS (json_extract(json, '$.createdAt')) STORED NOT NULL,
    updated INTEGER AS (json_extract(json, '$.updatedAt')) STORED NOT NULL,
    head INTEGER AS (json_extract(json, '$.headSeq')) STORED NOT NULL CHECK(head >= 0),
    archived INTEGER AS (coalesce(json_extract(json, '$.archivedMemberCount'), 0)) STORED NOT NULL,
    active_count INTEGER NOT NULL CHECK(active_count BETWEEN 0 AND 32)
  ) STRICT;
  CREATE UNIQUE INDEX active_coordinator ON groups(coordinator) WHERE status = 'active';
  CREATE INDEX groups_created ON groups(created DESC, id);
  CREATE INDEX groups_updated ON groups(status, updated DESC, created DESC, id);
  CREATE INDEX groups_by_coordinator ON groups(coordinator, id);
  CREATE INDEX groups_by_status ON groups(status, id);
  CREATE TABLE members (
    member_id INTEGER PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    json TEXT NOT NULL, name TEXT AS (json_extract(json, '$.name')) STORED NOT NULL,
    conversation_id INTEGER AS (json_extract(json, '$.conversationId')) STORED NOT NULL,
    ordinal INTEGER CHECK(ordinal > 0),
    CHECK(json_extract(json, '$.lifecycle') IS CASE WHEN ordinal IS NULL THEN 'active' ELSE 'archived' END),
    UNIQUE(group_id, name), UNIQUE(group_id, ordinal), UNIQUE(group_id, conversation_id)
  ) STRICT;
  CREATE UNIQUE INDEX active_worker ON members(conversation_id) WHERE ordinal IS NULL;
  CREATE INDEX members_by_conversation ON members(conversation_id, group_id);
  CREATE TABLE posts (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, seq INTEGER NOT NULL CHECK(seq > 0),
    json TEXT NOT NULL CHECK(json_extract(json, '$.groupId') IS group_id AND json_extract(json, '$.seq') IS seq),
    delegation TEXT NOT NULL CHECK(json_type(delegation) IS 'object'),
    sender TEXT AS (json_extract(json, '$.from')) STORED NOT NULL,
    kind TEXT AS (json_extract(json, '$.kind')) STORED NOT NULL,
    request_key TEXT AS (json_extract(json, '$.idempotencyKey')) STORED,
    CHECK(json_type(json, '$.resolvedTargets') IS 'array'),
    PRIMARY KEY(group_id, seq)
  ) STRICT;
  CREATE UNIQUE INDEX post_key ON posts(group_id, request_key) WHERE request_key IS NOT NULL;
  CREATE INDEX posts_by_kind ON posts(group_id, kind, seq);
  CREATE INDEX posts_by_sender ON posts(group_id, sender, seq);
  CREATE INDEX posts_with_snapshot ON posts(group_id, sender, seq) WHERE json_type(json, '$.worktreeSnapshot') IS NOT NULL;
  CREATE TABLE post_targets (
    group_id TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, wake INTEGER NOT NULL CHECK(wake IN (0,1)),
    PRIMARY KEY(group_id, seq, target), FOREIGN KEY(group_id, seq) REFERENCES posts(group_id, seq) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX posts_by_target ON post_targets(group_id, target, seq);
  CREATE INDEX wakeups_by_target ON post_targets(group_id, target, seq) WHERE wake = 1;
`

function transaction(db: DatabaseSync, write: () => void): void {
  db.exec('BEGIN IMMEDIATE')
  try { write(); db.exec('COMMIT') }
  catch (err) {
    // SQLITE_FULL and RAISE(ROLLBACK) can already have ended the transaction.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

function verifyStore(db: DatabaseSync, identity: string): void {
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new Error('缺少 Swarm 初始化标记或版本错误')
  const normalize = (sql: string) => sql.trim().replace(/\s+/g, ' ')
  const required = new Set(schema.split(';').map(normalize).filter(Boolean))
  for (const row of db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'").iterate()) {
    if (!required.delete(normalize(row.sql as string))) throw new Error('Swarm schema 不匹配')
  }
  if (required.size) throw new Error(`Swarm schema 不完整 (${[...required][0]!.split(' (')[0]})`)
  const store = db.prepare('SELECT id, group_count, (SELECT count(*) FROM groups) AS total FROM store_identity WHERE singleton = 1').get()
  if (!store || store.id !== identity || store.group_count !== store.total) throw new Error('库身份或编组总数不匹配')
  const check = db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check
  if (check !== 'ok') throw new Error(`SQLite 完整性检查失败 (${check})`)
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('存在失去关联的编组、成员或帖子')
  const incomplete = db.prepare(`SELECT id FROM groups AS g WHERE
    head <> (SELECT count(*) FROM posts WHERE group_id = g.id) OR
    head <> coalesce((SELECT max(seq) FROM posts WHERE group_id = g.id), 0) OR
    active_count <> (SELECT count(*) FROM members WHERE group_id = g.id AND ordinal IS NULL) OR
    archived <> (SELECT count(*) FROM members WHERE group_id = g.id AND ordinal IS NOT NULL) OR
    archived <> coalesce((SELECT max(ordinal) FROM members WHERE group_id = g.id), 0) LIMIT 1`).get()
  if (incomplete) throw new Error(`协作组 '${incomplete.id}' 成员或帖子缺失`)
  const invalidTarget = db.prepare(`SELECT group_id, seq FROM posts p WHERE
    json_array_length(json, '$.resolvedTargets') <> (SELECT count(*) FROM post_targets t WHERE t.group_id = p.group_id AND t.seq = p.seq)
    OR EXISTS (SELECT 1 FROM json_each(p.json, '$.resolvedTargets') AS recipient WHERE NOT EXISTS (
      SELECT 1 FROM post_targets t WHERE t.group_id = p.group_id AND t.seq = p.seq AND t.target = recipient.value
        AND t.wake = (json_extract(p.json, '$.wake') AND p.sender <> recipient.value)
    )) LIMIT 1`).get()
  if (invalidTarget) throw new Error(`协作组 '${invalidTarget.group_id}' 帖子 #${invalidTarget.seq} 收件人不一致`)
}

function openDatabase(dataDir: string): DatabaseSync {
  const path = join(dataDir, 'swarm.sqlite')
  const marker = `${path}.id`
  const legacy = join(dataDir, 'groups')
  const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })
  mkdirSync(dataDir, { recursive: true })
  if (stat(legacy)) {
    const dir = opendirSync(legacy)
    try {
      if (dir.readSync()) throw swarmError('swarm_legacy_storage', `发现旧版 Swarm 编组目录 ${legacy}。请先备份插件数据，再将历史 groups 目录移出 ${dataDir} 后重启。`, 500)
    } finally { dir.closeSync() }
  }
  let db: DatabaseSync | undefined
  try {
    const file = stat(path)
    const stamp = stat(marker)
    // An immutable identity survives loss or replacement of just the database. No group state lives outside SQLite.
    if (!file && (stamp || ['-wal', '-shm', '-journal'].some((suffix) => stat(path + suffix)))) throw new Error('主库缺失，仍有初始化标记或日志')
    if (file && (!file.isFile() || file.size === 0)) throw new Error('主库为空或不是普通文件')
    if (file && (!stamp?.isFile() || stamp.size !== 36)) throw new Error('Swarm 库身份文件缺失或无效')
    const identity = file ? readFileSync(marker, 'utf8') : randomUUID()
    if (!file) writeFileSync(marker, identity, { flag: 'wx', mode: 0o600, flush: true })
    db = new DatabaseSync(path, { enableForeignKeyConstraints: true })
    db.exec('PRAGMA cache_size = -3072; PRAGMA temp_store = FILE; PRAGMA synchronous = FULL')
    if (file) verifyStore(db, identity)
    else {
      const fresh = db
      transaction(db, () => {
        fresh.exec(schema)
        fresh.prepare('INSERT INTO store_identity VALUES (1, ?, 0)').run(identity)
        fresh.exec('PRAGMA user_version = 1')
      })
    }
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') throw new Error('无法启用 SQLite WAL')
    return db
  } catch (error) {
    db?.close()
    throw swarmError('swarm_doc_corrupt', `无法打开 ${path}，已停止对账。请检查并从同一备份恢复数据库及身份文件。${errorMessageOf(error)}`, 500)
  }
}

export function openSwarmStore(dataDir: string) {
  const db = openDatabase(dataDir)
  try {
    const catalog = createGroupCatalog(db)
    const board = createBoardStorage(db)
    const count = db.prepare('UPDATE store_identity SET group_count = group_count + ?')
    const remove = db.prepare('DELETE FROM groups WHERE id = ?')
    return {
      catalog, board,
      commit(record: CollabGroupRecord, posts: readonly BoardPost[] = [], delegation: ResourceDelegation) {
        const saved = { ...record, members: record.members.filter((m) => m.lifecycle === 'active') }
        const archived = record.members.length - saved.members.length
        if (archived) saved.archivedMemberCount = (record.archivedMemberCount ?? 0) + archived
        transaction(db, () => {
          let head = saved.headSeq - posts.length
          if (catalog.put(saved, record.members, head, record.archivedMemberCount ?? 0)) count.run(1)
          for (const post of posts) {
            if (post.groupId !== saved.id || post.seq !== ++head) throw new Error(`Invalid post sequence for ${saved.id}`)
            board.insert(post, delegation)
          }
        })
        return saved
      },
      remove(id: string) {
        transaction(db, () => { if (remove.run(id).changes) count.run(-1) })
      },
      close: () => db.close(),
    }
  } catch (error) { db.close(); throw error }
}
