import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, isPlainObject, isValidNodeId } from '@helmx/protocol'
import { createKeyedMutex } from '@helmx/env-io'
import { checkJsonBudget, encodeBoundedJson, MAX_DETAIL_BYTES, MAX_DETAIL_CACHE_BYTES } from '../budgets.js'
import type { RunDetail } from './types.js'

const DETAIL_LRU_CAP = 128

export function validSnapshotCoordinates(record: Record<string, unknown>): boolean {
  const coordinates = ['snapshotSeq', 'nodeEpoch', 'progressEpoch', 'progressCount']
  if (!coordinates.every((key) => record[key] === undefined || (Number.isSafeInteger(record[key]) && (record[key] as number) >= 0))) return false
  const indexes = record['progressIndexes']
  if (indexes === undefined) return true
  const count = record['progressCount']
  const progress = record['progress']
  return typeof count === 'number' && Array.isArray(progress) && Array.isArray(indexes) && indexes.length === progress.length &&
    indexes.every((index, i) => Number.isSafeInteger(index) && index >= 0 && index < count && (i === 0 || index > indexes[i - 1]))
}

/** Cache only the redacted file snapshot. Newer KV facts are overlaid by the repository on each read. */
export class RunDetailStore {
  private readonly lru = new Map<string, { detail: RunDetail; bytes: number }>()
  private cacheBytes = 0
  private readonly writes = createKeyedMutex()
  private readonly removing = new Set<string>()

  constructor(private readonly dataDir: string) {}

  get dir(): string { return join(this.dataDir, 'runs') }

  pathFor(runId: string): string {
    return join(this.dir, `${runId}.detail.json`)
  }

  write(snapshot: RunDetail): Promise<void> {
    const payload = encodeBoundedJson(snapshot, MAX_DETAIL_BYTES, 'workflow detail')!
    this.cache(snapshot, Buffer.byteLength(payload))
    return this.writes.run(snapshot.id, () => this.writeAtomic(snapshot, payload))
  }

  async remove(runId: string): Promise<void> {
    // Don't repopulate the cache from an older file while queued writes finish.
    this.removing.add(runId)
    this.evict(runId)
    try {
      await this.writes.run(runId, () => fsPromises.rm(this.pathFor(runId), { force: true }))
    } finally {
      this.removing.delete(runId)
    }
  }

  async flush(): Promise<void> {
    while (this.writes.size) await this.writes.drain()
  }

  private async writeAtomic(cachedSnapshot: RunDetail, payload: string): Promise<void> {
    const { id: runId } = cachedSnapshot
    const { dir } = this
    const target = this.pathFor(runId)
    const tmp = join(dir, `.detail-${runId}-${randomUUID()}.tmp`)
    try {
      await fsPromises.mkdir(dir, { recursive: true })
      const handle = await fsPromises.open(tmp, 'wx', 0o644)
      try {
        await handle.writeFile(payload, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fsPromises.rename(tmp, target)
    } catch (error) {
      if (this.lru.get(runId)?.detail === cachedSnapshot) this.evict(runId)
      await fsPromises.unlink(tmp).catch(() => {})
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('io_error', `failed to write workflow detail ${target}: ${err.message}`, 500, {
        path: target,
        code: err.code,
      })
    }
  }

  read(id: string): RunDetail | undefined {
    if (this.removing.has(id)) return undefined
    const cached = this.lru.get(id)
    if (cached !== undefined) {
      this.lru.delete(id)
      this.lru.set(id, cached)
      return cached.detail
    }
    const path = this.pathFor(id)
    const fail: (message: string) => never = (message) => {
      throw new HelmxError('workflow_record_corrupt', message, 500, { runId: id, path })
    }
    const tooLarge = (): never => {
      throw new HelmxError('workflow_detail_too_large', `workflow detail ${path} exceeds its read budget (${MAX_DETAIL_BYTES} bytes, depth 64)`, 413, { runId: id, path })
    }
    let fd: number | undefined
    let bytes: number
    let parsed: unknown
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      if (!stat.isFile()) fail(`workflow detail ${path} is not a regular file`)
      if (stat.size > MAX_DETAIL_BYTES) tooLarge()
      const buffer = Buffer.allocUnsafe(stat.size + 1)
      bytes = 0
      while (bytes < buffer.length) {
        const count = readSync(fd, buffer, bytes, buffer.length - bytes, null)
        if (count === 0) break
        bytes += count
      }
      if (bytes > MAX_DETAIL_BYTES) tooLarge()
      if (bytes !== stat.size) fail(`workflow detail ${path} changed during read`)
      parsed = JSON.parse(buffer.toString('utf8', 0, bytes))
      checkJsonBudget(parsed, MAX_DETAIL_BYTES * 2, tooLarge)
    } catch (error) {
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return undefined
      return fail(`failed to read workflow detail ${path}: ${err.message}`)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    if (!isPlainObject(parsed) || parsed['id'] !== id) {
      fail(`workflow detail ${path} has corrupted shape or id mismatch`)
    }
    const detail = parsed as unknown as RunDetail
    if (!validSnapshotCoordinates(parsed)) fail(`workflow detail ${path} has invalid progress snapshot coordinates`)
    if (detail.subagentSpec?.nodeId !== undefined && !isValidNodeId(detail.subagentSpec.nodeId)) {
      fail(`workflow detail ${path} has invalid subagentSpec.nodeId`)
    }
    this.cache(detail, bytes)
    return detail
  }

  private evict(runId: string): void {
    const previous = this.lru.get(runId)
    if (previous === undefined) return
    this.lru.delete(runId)
    this.cacheBytes -= previous.bytes
  }

  private cache(detail: RunDetail, bytes: number): void {
    this.evict(detail.id)
    this.lru.set(detail.id, { detail, bytes })
    this.cacheBytes += bytes
    while (this.lru.size > DETAIL_LRU_CAP || this.cacheBytes > MAX_DETAIL_CACHE_BYTES) {
      this.evict(this.lru.keys().next().value!)
    }
  }
}
