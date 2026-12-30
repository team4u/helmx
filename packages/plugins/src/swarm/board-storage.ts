import { s, validateOrThrow, type ResourceDelegation } from '@helmx/protocol'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_BOARD_POST_BYTES } from './admission.js'
import { assertBoardPost, swarmError, type BoardPost, type BoardPostKind } from './contracts.js'

const delegationSchema = s.object({
  subjects: s.array(s.string({ minLength: 1 }), { minItems: 1 }), query: s.boolean(),
  allowActions: s.optional(s.array(s.string())), principal: s.optional(s.string({ minLength: 1 })),
  conversationId: s.optional(s.integer({ minimum: 1 })),
  additionalOrigins: s.optional(s.array(s.integer({ minimum: 1 }))),
})

export const MAX_BOARD_PAGE_BYTES = 256 * 1024

export interface BoardScan {
  sinceSeq?: number; beforeSeq?: number; descending?: boolean; seqs?: readonly number[]
  from?: string; kind?: BoardPostKind; target?: string
}
export type ScanPosts = (groupId: string, scan?: BoardScan) => Iterable<BoardPost>

export function createBoardStorage(db: DatabaseSync) {
  const put = db.prepare('INSERT INTO posts(group_id, seq, json, delegation) VALUES (?, ?, ?, ?)')
  const delegation = db.prepare('SELECT delegation FROM posts WHERE group_id = ? AND seq = ?')
  const putTarget = db.prepare('INSERT INTO post_targets VALUES (?, ?, ?, ?)')
  const wakeups = db.prepare(`SELECT count(*) AS n FROM post_targets
    WHERE group_id = ? AND target = ? AND wake = 1 AND seq > ? AND seq <= ?`)
  const getByKey = db.prepare('SELECT json FROM posts WHERE group_id = ? AND request_key = ?')
  const snapshot = db.prepare(`SELECT json FROM posts WHERE group_id = ? AND sender = ?
    AND json_type(json, '$.worktreeSnapshot') IS NOT NULL ORDER BY seq DESC LIMIT 1`)
  const decode = (json: unknown) => assertBoardPost(JSON.parse(json as string))
  return {
    // Keep the original invocation private, including on chunked reads and idempotent replay.
    delegation(groupId: string, seq: number): ResourceDelegation {
      const row = delegation.get(groupId, seq)
      if (!row) throw swarmError('swarm_doc_corrupt', '未找到黑板投递委托', 500)
      const limit = JSON.parse(row.delegation as string)
      validateOrThrow(delegationSchema, limit, '黑板投递委托非法', 'swarm_doc_corrupt', 500)
      return limit
    },
    insert(post: BoardPost, limit: ResourceDelegation) {
      const json = JSON.stringify(post)
      if (Buffer.byteLength(json) > MAX_BOARD_POST_BYTES) throw swarmError('swarm_post_too_large', '黑板记录超过 240 KiB UTF-8 字节上限', 413)
      put.run(post.groupId, post.seq, json, JSON.stringify(limit))
      for (const target of post.resolvedTargets) putTarget.run(post.groupId, post.seq, target, Number(post.wake && post.from !== target))
    },
    countWakeups(groupId: string, target: string, after: number, head: number) {
      return Number(wakeups.get(groupId, target, after, head)!.n)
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
      // With a seq range SQLite can otherwise walk the entire board for an absent sender or kind.
      let source = 'posts'
      if (options.target !== undefined) {
        source = 'post_targets CROSS JOIN posts USING(group_id, seq)'
        filters.push('target = ?'); params.push(options.target)
      } else if (!options.seqs) {
        if (options.from !== undefined) source += ' INDEXED BY posts_by_sender'
        else if (options.kind !== undefined) source += ' INDEXED BY posts_by_kind'
      }
      const statement = db.prepare(`SELECT json FROM ${source} WHERE ${filters.join(' AND ')} ORDER BY seq ${options.descending ? 'DESC' : 'ASC'}`)
      for (const row of statement.iterate(...params)) yield decode(row.json)
    },
  }
}
