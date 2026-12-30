import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openSwarmStore } from '../../src/swarm/group-disk.js'
import type { BoardPost, CollabGroupRecord } from '../../src/swarm/contracts.js'

export const swarmDir = (dataDir: string) => join(dataDir, 'plugins', 'builtin%3Aswarm')

export function withSwarmDb<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, 'swarm.sqlite'))
  try { return fn(db) } finally { db.close() }
}

export function writeGroupFixture(dir: string, group: CollabGroupRecord, posts: BoardPost[] = []): void {
  const store = openSwarmStore(dir)
  try { store.commit(group, posts, { subjects: ['plugin:builtin:swarm'], query: false }) } finally { store.close() }
}

export function readStoredGroup(dir: string, groupId: string): CollabGroupRecord {
  return withSwarmDb(dir, (db) => {
    const row = db.prepare('SELECT json FROM groups WHERE id = ?').get(groupId)
    if (!row) throw new Error(`Missing Swarm fixture ${groupId}`)
    const members = db.prepare('SELECT json FROM members WHERE group_id = ? AND ordinal IS NULL ORDER BY rowid').all(groupId)
    return { ...JSON.parse(row.json as string), members: members.map((m) => JSON.parse(m.json as string)) }
  })
}

export const readGroupMeta = (dataDir: string, groupId: string) => readStoredGroup(swarmDir(dataDir), groupId)

export function mutateGroupMeta(dataDir: string, groupId: string, mutate: (group: CollabGroupRecord) => void, posts: BoardPost[] = []) {
  const group = readGroupMeta(dataDir, groupId)
  mutate(group)
  writeGroupFixture(swarmDir(dataDir), group, posts)
}
