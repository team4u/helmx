import { DatabaseSync } from 'node:sqlite'
import type { CollabGroupRecord, GroupMemberState } from './contracts.js'

export const MAX_GROUP_META_BYTES = 512 * 1024
export const ARCHIVED_MEMBER_PAGE_SIZE = 20

/** Archive ordinals above the count in meta.json belong to a write that did not commit. */
export function createGroupCatalog(path: string) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA cache_size = -1024;
    PRAGMA temp_store = FILE;
    CREATE TABLE IF NOT EXISTS archived_members (
      group_id TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT NOT NULL, conversation_id INTEGER NOT NULL,
      json TEXT NOT NULL, PRIMARY KEY(group_id, ordinal)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE loaded_members (
      group_id TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT NOT NULL, conversation_id INTEGER NOT NULL,
      json TEXT NOT NULL, PRIMARY KEY(group_id, ordinal), UNIQUE(group_id, name)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS archived_member_name ON archived_members(group_id, name);
    CREATE INDEX IF NOT EXISTS archived_by_conversation ON archived_members(conversation_id, group_id, ordinal);
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY, coordinator INTEGER NOT NULL, status TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, archived INTEGER NOT NULL, closed_json TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS groups_created ON groups(created DESC, id);
    CREATE INDEX IF NOT EXISTS groups_updated ON groups(updated DESC, created DESC, id);
    CREATE INDEX IF NOT EXISTS groups_by_coordinator ON groups(coordinator, updated DESC, created DESC, id);
  `)
  const putGroup = db.prepare('INSERT OR REPLACE INTO groups VALUES (?, ?, ?, ?, ?, ?, ?)')
  const trimArchive = db.prepare('DELETE FROM archived_members WHERE group_id = ? AND ordinal > ?')
  const putLoaded = db.prepare('INSERT INTO loaded_members VALUES (?, ?, ?, ?, ?)')
  const clearLoaded = db.prepare('DELETE FROM loaded_members WHERE group_id = ?')
  const promoteLoaded = db.prepare('INSERT INTO archived_members SELECT * FROM loaded_members WHERE group_id = ?')
  const putArchive = db.prepare('INSERT INTO archived_members VALUES (?, ?, ?, ?, ?)')
  const getByName = db.prepare('SELECT json FROM archived_members WHERE group_id = ? AND name = ? AND ordinal <= ? LIMIT 1')
  const getByConversation = db.prepare('SELECT json FROM archived_members WHERE group_id = ? AND conversation_id = ? AND ordinal <= ? LIMIT 1')
  const getClosedProjection = db.prepare(`SELECT id, coordinator, created, updated,
    json_extract(closed_json, '$.title') AS title, json_extract(closed_json, '$.headSeq') AS head,
    json_extract(closed_json, '$.closedAt') AS closed_at, json_extract(closed_json, '$.coordinatorDetached') AS detached
    FROM groups WHERE id = ? AND status = 'closed'`)
  const getClosed = db.prepare('SELECT closed_json FROM groups WHERE id = ?')
  const page = db.prepare('SELECT json, ordinal FROM archived_members WHERE group_id = ? AND ordinal <= ? ORDER BY ordinal DESC LIMIT ?')
  const archiveIds = db.prepare('SELECT conversation_id FROM archived_members WHERE group_id = ? AND ordinal <= ? ORDER BY ordinal')
  const groupIds = db.prepare('SELECT id FROM groups ORDER BY created DESC, id')
  const groupIdsAfter = db.prepare('SELECT id FROM groups WHERE created < ? OR (created = ? AND id > ?) ORDER BY created DESC, id')
  const groupIdsFor = db.prepare(`SELECT id FROM groups WHERE coordinator = ? OR id IN (
    SELECT a.group_id FROM archived_members a JOIN groups g ON g.id = a.group_id
    WHERE a.conversation_id = ? AND a.ordinal <= g.archived
  ) ORDER BY updated DESC, created DESC, id`)
  const nextRelated = db.prepare(`SELECT id FROM groups WHERE id > ? AND (coordinator = ? OR id IN (
    SELECT a.group_id FROM archived_members a JOIN groups g ON g.id = a.group_id
    WHERE a.conversation_id = ? AND a.ordinal <= g.archived AND a.group_id > ?
  )) ORDER BY id LIMIT 1`)
  const latestClosedIds = db.prepare("SELECT id FROM groups WHERE status = 'closed' ORDER BY updated DESC, created DESC, id LIMIT ?")
  const closedIds = db.prepare("SELECT id FROM groups WHERE status = 'closed' AND id > ? ORDER BY id LIMIT 1")
  const lastOrdinal = db.prepare('SELECT max(ordinal) AS ordinal FROM archived_members WHERE group_id = ? AND ordinal <= ?')
  const memberOf = (row: Record<string, unknown> | undefined) => row ? JSON.parse(row.json as string) as GroupMemberState : undefined
  return {
    resetGroups() { db.exec('DELETE FROM groups') },
    stageArchive(groupId: string, count: number, members: readonly GroupMemberState[]) {
      db.exec('BEGIN')
      try {
        trimArchive.run(groupId, count)
        if ((lastOrdinal.get(groupId, count)?.ordinal ?? 0) !== count) throw new Error(`Missing archived members for swarm group ${groupId} at #${count}`)
        for (const [i, m] of members.entries()) putArchive.run(groupId, count + i + 1, m.name, m.conversationId, JSON.stringify(m))
        db.exec('COMMIT')
      } catch (err) { db.exec('ROLLBACK'); throw err }
    },
    stageLoaded(groupId: string, count: number, members: readonly GroupMemberState[]) {
      for (const [i, m] of members.entries()) putLoaded.run(groupId, count + i + 1, m.name, m.conversationId, JSON.stringify(m))
    },
    promoteLoaded(groupId: string) {
      db.exec('BEGIN')
      try {
        trimArchive.run(groupId, 0)
        promoteLoaded.run(groupId); clearLoaded.run(groupId)
        db.exec('COMMIT')
      } catch (err) { db.exec('ROLLBACK'); throw err }
    },
    put(group: CollabGroupRecord) {
      putGroup.run(group.id, group.coordinatorConversationId, group.status, group.createdAt, group.updatedAt, group.archivedMemberCount ?? 0,
        group.status === 'closed' ? JSON.stringify(group) : null)
    },
    getClosed(id: string): CollabGroupRecord | undefined {
      const json = getClosed.get(id)?.closed_json
      return typeof json === 'string' ? JSON.parse(json) as CollabGroupRecord : undefined
    },
    getClosedProjection(id: string): CollabGroupRecord | undefined {
      const row = getClosedProjection.get(id)
      if (!row) return undefined
      return { id, coordinatorConversationId: Number(row.coordinator), createdAt: Number(row.created), updatedAt: Number(row.updated),
        title: row.title as string, status: 'closed', headSeq: Number(row.head), members: [],
        coordinatorPendingSeq: 0, coordinatorNotifiedSeq: 0,
        ...(typeof row.closed_at === 'number' ? { closedAt: row.closed_at } : {}),
        ...(row.detached === 1 ? { coordinatorDetached: true } : {}),
      }
    },
    findMember(group: CollabGroupRecord, target: string | number) {
      return memberOf((typeof target === 'string' ? getByName : getByConversation).get(group.id, target, group.archivedMemberCount ?? 0))
    },
    page(group: CollabGroupRecord, before = Infinity) {
      const members: GroupMemberState[] = []
      let next: number | undefined, bytes = 0
      for (const row of page.iterate(group.id, Math.min(group.archivedMemberCount ?? 0, before - 1), ARCHIVED_MEMBER_PAGE_SIZE + 1)) {
        bytes += Buffer.byteLength(row.json as string)
        if (members.length === ARCHIVED_MEMBER_PAGE_SIZE || (members.length > 0 && bytes > 96 * 1024)) return { members, next }
        members.push(memberOf(row)!); next = Number(row.ordinal)
      }
      return { members, next: undefined }
    },
    *archivedConversationIds(group: CollabGroupRecord) {
      for (const row of archiveIds.iterate(group.id, group.archivedMemberCount ?? 0)) yield Number(row.conversation_id)
    },
    *ids(after?: CollabGroupRecord) {
      const rows = after ? groupIdsAfter.iterate(after.createdAt, after.createdAt, after.id) : groupIds.iterate()
      for (const row of rows) yield row.id as string
    },
    *idsFor(id: number) { for (const row of groupIdsFor.iterate(id, id)) yield row.id as string },
    *recentClosedIds(limit: number) { for (const row of latestClosedIds.iterate(limit)) yield row.id as string },
    nextRelatedId(id: number, after: string) { return nextRelated.get(after, id, id, after)?.id as string | undefined },
    nextClosedId(after: string) { return closedIds.get(after)?.id as string | undefined },
    remove(id: string) { db.prepare('DELETE FROM groups WHERE id = ?').run(id); trimArchive.run(id, 0) },
    close() { db.close() },
  }
}
