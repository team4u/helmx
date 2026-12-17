/**
 * builtin:swarm WAL persistence and disk recovery helpers (`meta.json` + `board.jsonl`).
 */
import { mkdir, open, stat, truncate } from 'node:fs/promises'
import { validateOrThrow } from '@helmx/protocol'
import { errorMessageOf } from '../shared-helpers.js'
import {
  assertCollabGroupRecord, isEnoent, memberStateSchema, swarmError,
  type BoardPost, type CollabGroupRecord, type GroupMemberState,
} from './contracts.js'
import { MAX_GROUP_META_BYTES } from './group-catalog.js'
import { MAX_BOARD_POST_BYTES } from './admission.js'
import { readGroupMetaFields } from './group-meta-reader.js'

export interface SwarmDiskPorts {
  readonly groupDirOf: (groupId: string) => string
  readonly metaPathOf: (groupId: string) => string
  readonly boardPathOf: (groupId: string) => string
  readonly commitMeta: (record: CollabGroupRecord) => Promise<CollabGroupRecord>
  readonly afterMetaCommit: (record: CollabGroupRecord) => void
  readonly pendingRollbacks: Map<string, number>
  readonly indexPost: (post: BoardPost, json: string) => void
  readonly checkpointBoard: (groupId: string, head: number, path: string) => Promise<void>
  readonly logDiagnostic: (message: string) => void
}

/** WAL write order: append + datasync `board.jsonl` BEFORE committing `meta.json`; truncate back if `commitMeta` fails. */
export async function appendPostAndPersistMetaLocked(
  ports: Pick<SwarmDiskPorts, 'groupDirOf' | 'boardPathOf' | 'commitMeta' | 'afterMetaCommit' | 'logDiagnostic' | 'indexPost' | 'checkpointBoard' | 'pendingRollbacks'>,
  groupId: string, post: BoardPost, next: CollabGroupRecord,
): Promise<CollabGroupRecord> {
  const json = JSON.stringify(post)
  if (Buffer.byteLength(json) > MAX_BOARD_POST_BYTES) throw swarmError('swarm_post_too_large', '黑板记录超过 240 KiB UTF-8 字节上限', 413)
  await mkdir(ports.groupDirOf(groupId), { recursive: true })
  const boardPath = ports.boardPathOf(groupId)
  const pending = ports.pendingRollbacks.get(groupId)
  if (pending !== undefined) {
    await truncate(boardPath, pending)
    ports.pendingRollbacks.delete(groupId)
  }
  let priorByteLength = 0
  try { priorByteLength = (await stat(boardPath)).size } catch (err) { if (!isEnoent(err)) throw err }
  let saved: CollabGroupRecord
  try {
    const handle = await open(boardPath, 'a')
    try { await handle.writeFile(`${json}\n`, 'utf8'); await handle.datasync() }
    finally { await handle.close() }
    ports.indexPost(post, json)
    saved = await ports.commitMeta(next)
  } catch (err) {
    try { await truncate(boardPath, priorByteLength) }
    catch (rollbackErr) {
      if (!isEnoent(rollbackErr) || priorByteLength !== 0) {
        ports.pendingRollbacks.set(groupId, priorByteLength)
        ports.logDiagnostic(`回滚截断协作组 '${groupId}' board.jsonl 失败：${errorMessageOf(rollbackErr)}`)
      }
    }
    throw err
  }
  ports.afterMetaCommit(saved)
  await ports.checkpointBoard(groupId, saved.headSeq, boardPath).catch((err) => ports.logDiagnostic(`更新协作组 '${groupId}' 黑板索引检查点失败：${errorMessageOf(err)}`))
  return saved
}

export async function commitMetaAndRelease(ports: Pick<SwarmDiskPorts, 'commitMeta' | 'afterMetaCommit'>, record: CollabGroupRecord): Promise<CollabGroupRecord> {
  const saved = await ports.commitMeta(record)
  ports.afterMetaCommit(saved)
  return saved
}

export async function loadGroupFromDisk(
  ports: Pick<SwarmDiskPorts, 'metaPathOf'>, groupId: string,
  stageArchive: (count: number, members: readonly GroupMemberState[]) => void,
): Promise<{ record: CollabGroupRecord; compacted: boolean }> {
  const path = ports.metaPathOf(groupId)
  try {
    const size = (await stat(path)).size
    let record: CollabGroupRecord, compacted = false
    if (size <= MAX_GROUP_META_BYTES) {
      const handle = await open(path, 'r')
      try {
        const bytes = Buffer.allocUnsafe(size)
        for (let offset = 0; offset < size;) {
          const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
          if (bytesRead === 0) throw new Error('meta.json 读取不完整')
          offset += bytesRead
        }
        record = assertCollabGroupRecord(JSON.parse(bytes.toString('utf8')))
      } finally { await handle.close() }
    } else {
      const active: GroupMemberState[] = [], archived: GroupMemberState[] = []
      let count = 0, activeBytes = 0, archiveBytes = 0
      const flush = (): void => {
        if (archived.length === 0) return
        stageArchive(count, archived); count += archived.length; archived.length = 0; archiveBytes = 0
      }
      const fields = await readGroupMetaFields(path, (value) => {
        validateOrThrow(memberStateSchema, value, '协作组成员非法', 'swarm_doc_corrupt', 500)
        const member = value as GroupMemberState
        if (member.inflightWakeup && member.inflightWakeup.fromSeq > member.inflightWakeup.toSeq) throw new Error(`成员 '${member.name}' 唤醒范围非法`)
        const bytes = Buffer.byteLength(JSON.stringify(member))
        if (member.lifecycle === 'archived') {
          archived.push(member); archiveBytes += bytes
          if (archiveBytes >= 96 * 1024 || archived.length >= 32) flush()
        } else {
          active.push(member); activeBytes += bytes
          if (activeBytes > MAX_GROUP_META_BYTES || active.length > 32) throw new Error('活跃成员元数据超过大小或条数上限')
        }
      })
      record = assertCollabGroupRecord(fields)
      if (record.archivedMemberCount) throw new Error('meta.json 已分离归档成员，剩余字段超过大小上限')
      flush()
      compacted = count > 0
      record = assertCollabGroupRecord({ ...record, members: active, ...(compacted ? { archivedMemberCount: count } : {}) })
    }
    if (record.id !== groupId) throw new Error(`meta.json.id '${record.id}' 与目录不一致`)
    return { record, compacted }
  } catch (err) {
    throw swarmError('swarm_doc_corrupt', `协作组 '${groupId}' 无法读取 meta.json：${errorMessageOf(err)}`, 500, { groupId })
  }
}
