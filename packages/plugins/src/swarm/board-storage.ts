import { open, stat } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { assertBoardPost, isEnoent, swarmError, type BoardPost, type BoardPostKind } from './contracts.js'

export const MAX_BOARD_PAGE_BYTES = 256 * 1024
const MAX_WAL_LINE_BYTES = 2 * 1024 * 1024

export interface BoardScan {
  sinceSeq?: number; beforeSeq?: number; descending?: boolean; seqs?: readonly number[]
  from?: string; kind?: BoardPostKind; target?: string
}
export type ScanPosts = (groupId: string, scan?: BoardScan) => Iterable<BoardPost>

function corrupt(groupId: string, detail: string) {
  return swarmError('swarm_doc_corrupt', `协作组 '${groupId}' board.jsonl ${detail}`, 500, { groupId })
}

async function* walLines(handle: Awaited<ReturnType<typeof open>>, groupId: string) {
  const chunk = Buffer.allocUnsafe(64 * 1024)
  let fragments: Buffer[] = [], size = 0, end = 0
  for (let position = 0;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
    if (bytesRead === 0) break
    position += bytesRead
    for (let start = 0; start < bytesRead;) {
      const next = chunk.subarray(start, bytesRead).indexOf(10)
      const length = next < 0 ? bytesRead - start : next
      size += length
      if (size > MAX_WAL_LINE_BYTES) throw corrupt(groupId, '单行超过 2 MiB')
      const fragment = chunk.subarray(start, start + length)
      if (next < 0) { fragments.push(Buffer.from(fragment)); break }
      const line = fragments.length === 0 ? fragment.toString('utf8') : Buffer.concat([...fragments, fragment], size).toString('utf8')
      end += size + 1
      yield { line, end, terminated: true }
      fragments = []; size = 0; start += length + 1
    }
  }
  if (size > 0) yield { line: Buffer.concat(fragments, size).toString('utf8'), end: end + size, terminated: false }
}

/** The index is derived from the WAL. Reads always use the head committed in meta.json. */
export function createBoardStorage(path: string) {
  const db = new DatabaseSync(path)
  // The index and its checkpoint can be replayed together from board.jsonl at the committed head.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -2048;
    PRAGMA temp_store = FILE;
    CREATE TABLE IF NOT EXISTS board_index (
      group_id TEXT NOT NULL, seq INTEGER NOT NULL, sender TEXT NOT NULL, kind TEXT NOT NULL,
      request_key TEXT, json TEXT NOT NULL, PRIMARY KEY(group_id, seq)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS board_by_key ON board_index(group_id, request_key, seq) WHERE request_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS board_by_kind ON board_index(group_id, kind, seq);
    CREATE INDEX IF NOT EXISTS board_by_sender ON board_index(group_id, sender, seq);
    CREATE TABLE IF NOT EXISTS board_checkpoint (
      group_id TEXT PRIMARY KEY, head INTEGER NOT NULL, signature TEXT NOT NULL
    ) WITHOUT ROWID;
  `)
  const put = db.prepare('INSERT OR REPLACE INTO board_index VALUES (?, ?, ?, ?, ?, ?)')
  const clear = db.prepare('DELETE FROM board_index WHERE group_id = ?')
  const getCheckpoint = db.prepare('SELECT head, signature FROM board_checkpoint WHERE group_id = ?')
  const putCheckpoint = db.prepare('INSERT OR REPLACE INTO board_checkpoint VALUES (?, ?, ?)')
  const clearCheckpoint = db.prepare('DELETE FROM board_checkpoint WHERE group_id = ?')
  const getByKey = db.prepare('SELECT json FROM board_index WHERE group_id = ? AND request_key = ? AND seq <= ? ORDER BY seq LIMIT 1')
  const write = (post: BoardPost, json = JSON.stringify(post)): void => {
    put.run(post.groupId, post.seq, post.from, post.kind, post.idempotencyKey ?? null, json)
  }
  const signatureOf = async (boardPath: string): Promise<string> => {
    try {
      const s = await stat(boardPath, { bigint: true })
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch (err) { if (isEnoent(err)) return 'missing'; throw err }
  }
  return {
    write,
    async checkpoint(groupId: string, head: number, boardPath: string) {
      putCheckpoint.run(groupId, head, await signatureOf(boardPath))
    },
    async recover(groupId: string, head: number, boardPath: string, log: (text: string) => void) {
      const signature = await signatureOf(boardPath)
      const cached = getCheckpoint.get(groupId)
      if (cached?.head === head && cached.signature === signature) return
      clearCheckpoint.run(groupId); clear.run(groupId)
      if (signature === 'missing') {
        if (head !== 0) throw corrupt(groupId, `缺失，但 meta.headSeq=${head}`)
        putCheckpoint.run(groupId, head, signature)
        return
      }
      const handle = await open(boardPath, 'r+')
      let seq = 0, committedEnd = 0, tail = false
      let batch: Array<{ post: BoardPost; line: string }> = [], batchBytes = 0
      const flush = () => {
        db.exec('BEGIN')
        try { for (const { post, line } of batch) write(post, line); db.exec('COMMIT') }
        catch (err) { db.exec('ROLLBACK'); throw err }
        batch = []; batchBytes = 0
      }
      try {
        for await (const row of walLines(handle, groupId)) {
          seq += 1
          if (seq > head + 1) throw corrupt(groupId, `超出 meta.headSeq=${head} 多行，拒绝丢弃`)
          let json: unknown
          try { json = JSON.parse(row.line) } catch {
            if (seq <= head) throw corrupt(groupId, `第 ${seq} 行 JSON 非法`)
          }
          if (json !== undefined || seq <= head) {
            const post = assertBoardPost(json)
            if (post.seq !== seq || post.groupId !== groupId) throw corrupt(groupId, `第 ${seq} 行序号或 groupId 异常`)
            if (seq <= head) {
              if (!row.terminated && seq === head) {
                await handle.write('\n', row.end, 'utf8'); await handle.datasync()
              }
              batch.push({ post, line: row.line }); batchBytes += Buffer.byteLength(row.line)
              if (batch.length >= 64 || batchBytes >= 512 * 1024) { flush(); await setImmediate() }
              committedEnd = row.end + (row.terminated ? 0 : 1)
            }
          }
          tail = seq > head
        }
        if (seq < head) throw corrupt(groupId, `只有 ${seq} 行，少于 meta.headSeq=${head}`)
        if (batch.length > 0) flush()
        if (tail) {
          await handle.truncate(committedEnd); await handle.datasync()
          log(`协作组 '${groupId}' 已按 meta.headSeq=${head} 截断未提交的 board.jsonl 尾行`)
        }
        putCheckpoint.run(groupId, head, await signatureOf(boardPath))
      } finally { await handle.close() }
    },
    findByKey(groupId: string, head: number, key: string): BoardPost | undefined {
      const row = getByKey.get(groupId, key, head)
      return row ? JSON.parse(row.json as string) as BoardPost : undefined
    },
    *scan(groupId: string, head: number, options: BoardScan = {}): Iterable<BoardPost> {
      const end = Math.min(head, (options.beforeSeq ?? Infinity) - 1)
      const params: Array<number | string> = [groupId, options.sinceSeq ?? 0, end]
      const filters = ['group_id = ?', 'seq > ?', 'seq <= ?']
      if (options.from !== undefined) { filters.push('sender = ?'); params.push(options.from) }
      if (options.kind !== undefined) { filters.push('kind = ?'); params.push(options.kind) }
      if (options.target !== undefined) {
        filters.push('EXISTS (SELECT 1 FROM json_each(board_index.json, \'$.resolvedTargets\') WHERE value = ?)')
        params.push(options.target)
      }
      if (options.seqs !== undefined) {
        filters.push('seq IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(options.seqs))
      }
      const statement = db.prepare(`SELECT json FROM board_index WHERE ${filters.join(' AND ')} ORDER BY seq ${options.descending ? 'DESC' : 'ASC'}`)
      for (const row of statement.iterate(...params)) yield JSON.parse(row.json as string) as BoardPost
    },
    remove(groupId: string) { clearCheckpoint.run(groupId); clear.run(groupId) },
    close() { db.close() },
  }
}
