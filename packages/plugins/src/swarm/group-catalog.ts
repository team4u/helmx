import type { DatabaseSync } from 'node:sqlite'
import { validateOrThrow } from '@helmx/protocol'
import { EXECUTION_SOURCE_SCHEMA } from '../contracts.js'
import { assertCollabGroupRecord, memberStateSchema, swarmError, type CollabGroupRecord, type GroupMemberState } from './contracts.js'

export const MAX_GROUP_META_BYTES = 512 * 1024
export const ARCHIVED_MEMBER_PAGE_SIZE = 20

export function createGroupCatalog(db: DatabaseSync) {
  const existing = db.prepare('SELECT head, archived FROM groups WHERE id = ?')
  const insert = db.prepare('INSERT INTO groups(id, json, active_count) VALUES (?, ?, ?)')
  const update = db.prepare('UPDATE groups SET json = ?, active_count = ? WHERE id = ?')
  const putMember = db.prepare(`INSERT INTO members(group_id, json, ordinal) VALUES (?, ?, ?)
    ON CONFLICT(group_id, name) DO UPDATE SET json = excluded.json, ordinal = excluded.ordinal
    WHERE members.ordinal IS NULL AND members.conversation_id = excluded.conversation_id AND members.json <> excluded.json`)
  const unchanged = db.prepare('SELECT 1 FROM members WHERE group_id = ? AND name = ? AND ordinal IS NULL AND json = ?')
  const activeCount = db.prepare('SELECT count(*) AS n FROM members WHERE group_id = ? AND ordinal IS NULL')
  const getByName = db.prepare('SELECT json FROM members WHERE group_id = ? AND name = ? AND ordinal <= ?')
  const getByConversation = db.prepare('SELECT json FROM members WHERE group_id = ? AND conversation_id = ? AND ordinal <= ?')
  const recentClosed = db.prepare(`SELECT id, coordinator, created, updated,
    json_extract(json, '$.source') AS source, json_extract(json, '$.workId') AS work_id, json_extract(json, '$.revision') AS revision,
    json_extract(json, '$.title') AS title, json_extract(json, '$.headSeq') AS head,
    json_extract(json, '$.closedAt') AS closed_at, json_extract(json, '$.coordinatorDetached') AS detached
    FROM groups WHERE status = 'closed' ORDER BY updated DESC, created DESC, id LIMIT ?`)
  const closedCreation = db.prepare(`SELECT id FROM groups
    WHERE coordinator = ? AND status = 'closed' AND json_extract(json, '$.createKey') = ? LIMIT 1`)
  const getClosed = db.prepare("SELECT json FROM groups WHERE id = ? AND status = 'closed'")
  const getActive = db.prepare("SELECT json FROM groups WHERE status = 'active' ORDER BY id")
  const activeMembers = db.prepare('SELECT json FROM members WHERE group_id = ? AND ordinal IS NULL ORDER BY member_id LIMIT 32')
  const page = db.prepare('SELECT json, ordinal FROM members WHERE group_id = ? AND ordinal <= ? ORDER BY ordinal DESC LIMIT ?')
  const groupIds = db.prepare('SELECT id FROM groups ORDER BY created DESC, id')
  const groupIdsAfter = db.prepare('SELECT id FROM groups WHERE created < ? OR (created = ? AND id > ?) ORDER BY created DESC, id')
  const groupIdsFor = db.prepare(`SELECT id FROM groups WHERE id IN (
    SELECT id FROM groups WHERE coordinator = ? UNION SELECT group_id FROM members WHERE conversation_id = ?
  ) ORDER BY updated DESC, created DESC, id`)
  const nextRelated = db.prepare(`SELECT id FROM groups WHERE coordinator = ? AND id > ?
    UNION ALL SELECT group_id FROM members WHERE conversation_id = ? AND group_id > ? ORDER BY id LIMIT 1`)
  const closedIds = db.prepare("SELECT id FROM groups WHERE status = 'closed' AND id > ? ORDER BY id LIMIT 1")
  const memberOf = (row: Record<string, unknown> | undefined) => {
    if (!row) return undefined
    const value = JSON.parse(row.json as string)
    validateOrThrow(memberStateSchema, value, '协作组成员非法', 'swarm_doc_corrupt', 500)
    return value as GroupMemberState
  }
  const decodeSource = (json: string) => {
    const source = JSON.parse(json)
    validateOrThrow(EXECUTION_SOURCE_SCHEMA, source, '协作组消息来源非法', 'swarm_doc_corrupt', 500)
    return source
  }
  const decode = (json: string): CollabGroupRecord => {
    const group = JSON.parse(json) as CollabGroupRecord
    group.members = activeMembers.all(group.id).map((row) => JSON.parse(row.json as string))
    return assertCollabGroupRecord(group)
  }
  return {
    put(group: CollabGroupRecord, members: readonly GroupMemberState[], previousHead: number, previousCount: number) {
      const { id, members: active, ...fields } = group
      if (Buffer.byteLength(JSON.stringify(group)) > MAX_GROUP_META_BYTES) throw swarmError('swarm_meta_too_large', '协作组元数据超过 512 KiB', 413, { groupId: id })
      const current = existing.get(id)
      if ((current?.head ?? 0) !== previousHead || (current?.archived ?? 0) !== previousCount) {
        throw swarmError('swarm_doc_corrupt', `协作组 '${id}' 黑板序号或归档计数不一致`, 500)
      }
      const json = JSON.stringify({ id, ...fields })
      if (current) update.run(json, active.length, id)
      else insert.run(id, json, active.length)
      let ordinal = previousCount
      for (const member of members) {
        const archived = member.lifecycle === 'archived'
        const payload = JSON.stringify(member)
        const result = putMember.run(id, payload, archived ? ++ordinal : null)
        if (!result.changes && (archived || !unchanged.get(id, member.name, payload))) {
          throw swarmError('swarm_member_conflict', `协作组 '${id}' 成员 '${member.name}' 已归档或会话不一致`, 409)
        }
      }
      if (activeCount.get(id)?.n !== active.length) throw swarmError('swarm_member_conflict', `协作组 '${id}' 活跃成员不一致`, 409)
      return !current
    },
    *activeGroups() {
      for (const row of getActive.iterate()) yield decode(row.json as string)
    },
    closedCreationId(coordinatorId: number, key: string) {
      return closedCreation.get(coordinatorId, key)?.id as string | undefined
    },
    getClosed(id: string): CollabGroupRecord | undefined {
      const row = getClosed.get(id)
      return row && decode(row.json as string)
    },
    recentClosedProjections(limit: number): CollabGroupRecord[] {
      return recentClosed.all(limit).map((row) => ({
        id: row.id as string, coordinatorConversationId: Number(row.coordinator), createdAt: Number(row.created), updatedAt: Number(row.updated),
        ...(typeof row.source === 'string' && { source: decodeSource(row.source) }),
        ...(typeof row.work_id === 'string' ? { workId: row.work_id, revision: Number(row.revision) } : {}),
        title: row.title as string, status: 'closed', headSeq: Number(row.head), members: [],
        coordinatorPendingSeq: 0, coordinatorNotifiedSeq: 0,
        ...(typeof row.closed_at === 'number' ? { closedAt: row.closed_at } : {}),
        ...(row.detached === 1 ? { coordinatorDetached: true } : {}),
      }))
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
      // Acknowledging errors can yield to another group between rows. Do not share that cursor.
      const archiveIds = db.prepare('SELECT conversation_id FROM members WHERE group_id = ? AND ordinal <= ? ORDER BY ordinal')
      for (const row of archiveIds.iterate(group.id, group.archivedMemberCount ?? 0)) yield Number(row.conversation_id)
    },
    *ids(after?: CollabGroupRecord) {
      const rows = after ? groupIdsAfter.iterate(after.createdAt, after.createdAt, after.id) : groupIds.iterate()
      for (const row of rows) yield row.id as string
    },
    *idsFor(id: number) { for (const row of groupIdsFor.iterate(id, id)) yield row.id as string },
    nextRelatedId(id: number, after: string) { return nextRelated.get(id, after, id, after)?.id as string | undefined },
    nextClosedId(after: string) { return closedIds.get(after)?.id as string | undefined },
  }
}
