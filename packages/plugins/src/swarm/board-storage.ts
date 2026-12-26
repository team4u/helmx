import type { DatabaseSync } from 'node:sqlite'
import { MAX_BOARD_POST_BYTES } from './admission.js'
import { assertBoardPost, swarmError, type BoardPost, type BoardPostKind } from './contracts.js'

export const MAX_BOARD_PAGE_BYTES = 256 * 1024

export interface BoardScan {
  sinceSeq?: number; beforeSeq?: number; descending?: boolean; seqs?: readonly number[]
  from?: string; kind?: BoardPostKind; target?: string
}
export type ScanPosts = (groupId: string, scan?: BoardScan) => Iterable<BoardPost>

export function createBoardStorage(db: DatabaseSync) {
  const put = db.prepare('INSERT INTO posts(group_id, seq, json) VALUES (?, ?, ?)')
  const putTarget = db.prepare('INSERT INTO post_targets VALUES (?, ?, ?)')
  const getByKey = db.prepare('SELECT json FROM posts WHERE group_id = ? AND request_key = ?')
  const snapshot = db.prepare(`SELECT json FROM posts WHERE group_id = ? AND sender = ?
    AND json_type(json, '$.worktreeSnapshot') IS NOT NULL ORDER BY seq DESC LIMIT 1`)
  const decode = (json: unknown) => assertBoardPost(JSON.parse(json as string))
  return {
    insert(post: BoardPost) {
      const json = JSON.stringify(post)
      if (Buffer.byteLength(json) > MAX_BOARD_POST_BYTES) throw swarmError('swarm_post_too_large', '黑板记录超过 240 KiB UTF-8 字节上限', 413)
      put.run(post.groupId, post.seq, json)
      for (const target of post.resolvedTargets) putTarget.run(post.groupId, post.seq, target)
    },
    findByKey(groupId: string, key: string): BoardPost | undefined {
      const row = getByKey.get(groupId, key)
      return row && decode(row.json)
    },
    latestSnapshot(groupId: string, from: string): BoardPost | undefined {
      const row = snapshot.get(groupId, from)
      return row && decode(row.json)
    },
    *scan(groupId: string, head: number, options: BoardScan = {}): Iterable<BoardPost> {
      const end = Math.min(head, (options.beforeSeq ?? Infinity) - 1)
      const params: Array<number | string> = [groupId, options.sinceSeq ?? 0, end]
      const filters = ['group_id = ?', 'seq > ?', 'seq <= ?']
      if (options.from !== undefined) { filters.push('sender = ?'); params.push(options.from) }
      if (options.kind !== undefined) { filters.push('kind = ?'); params.push(options.kind) }
      if (options.seqs !== undefined) {
        filters.push('seq IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(options.seqs))
      }
      // Drive sparse target reads from the covering index, even when the group has a long history.
      let source = 'posts'
      if (options.target !== undefined) {
        source = 'post_targets CROSS JOIN posts USING(group_id, seq)'
        filters.push('target = ?'); params.push(options.target)
      }
      const statement = db.prepare(`SELECT json FROM ${source} WHERE ${filters.join(' AND ')} ORDER BY seq ${options.descending ? 'DESC' : 'ASC'}`)
      for (const row of statement.iterate(...params)) yield decode(row.json)
    },
  }
}
