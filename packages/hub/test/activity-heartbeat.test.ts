/**
 * Activity heartbeat writer (`activity-heartbeat.ts`): immediate write, periodic refresh,
 * synchronous idle->busy transition rewrite, stop-time removal, and write failure recovery.
 */
import type { HubActivityCounts, HubActivityFile } from '@helmx/protocol'
import { useTempDir, waitFor } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { describe, it, test } from 'vitest'
import { hubActivityFilePath, startActivityHeartbeat } from '../src/activity-heartbeat.js'
import { emptyCounts } from './helpers/hub-test-env.js'

const IDLE: HubActivityCounts = emptyCounts()
const parseFile = async (file: string) => JSON.parse(await fsp.readFile(file, 'utf8')) as HubActivityFile
/** 心跳文件在写入失败到下一次重写之间合法地不存在（fail-closed），轮询时把 ENOENT 视为「尚未刷新」。 */
const parseFileIfPresent = async (file: string): Promise<HubActivityFile | undefined> =>
  parseFile(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error })

describe('activity heartbeat writer', () => {
  test('hubActivityFilePath places heartbeat at data dir root', () => {
    assert.equal(hubActivityFilePath('/data'), path.join('/data', 'hub-activity.json'))
  })

  it('writes immediately on start, refreshes periodically, rewrites synchronously on idle->busy, and recovers from write errors', async (t) => {
    // 1. Immediate + periodic + stop removal
    const dir1 = useTempDir(t, 'helmx-activity-hb1-')
    const file1 = hubActivityFilePath(dir1)
    let counts1 = { ...IDLE }
    const h1 = startActivityHeartbeat({ file: file1, port: 3202, snapshot: () => counts1, subscribeBusyEntered: () => () => undefined, intervalMs: 60 })
    t.onTestFinished(() => h1.stop())
    const first = await parseFile(file1)
    assert.deepEqual([first.schema, first.pid, first.ppid, first.port, first.counts], [1, process.pid, process.ppid, 3202, IDLE])
    assert.ok(first.updatedAt <= Date.now() + 1_000 && (process.platform !== 'linux' || (typeof first.startTime === 'number' && first.startTime > 0)))
    counts1 = { ...IDLE, activeConversations: 1 }
    // Windows 杀毒或索引器会让周期性 rename 覆盖已有文件瞬时 EPERM，写入器按设计移除旧心跳并在下一拍重写；只断言刷新最终可见。
    await waitFor(async () => (await parseFileIfPresent(file1))?.counts.activeConversations === 1, { timeoutMs: 5_000 })
    await h1.stop()
    await assert.rejects(fsp.readFile(file1))
    await h1.stop()

    // 2. Synchronous idle->busy transition
    const file2 = hubActivityFilePath(useTempDir(t, 'helmx-activity-hb2-'))
    let counts2 = { ...IDLE }
    let listener: (() => void) | undefined
    const h2 = startActivityHeartbeat({ file: file2, port: 3202, snapshot: () => counts2, subscribeBusyEntered: (l) => { listener = l; return () => { listener = undefined } }, intervalMs: 3_600_000 })
    t.onTestFinished(() => h2.stop())
    await parseFile(file2)
    counts2 = { activeConversations: 2, activeCompactions: 1, queuedConversations: 0, settlingConversations: 0 }
    const transition = listener!
    transition()
    const rec2 = await parseFile(file2)
    assert.ok(rec2.counts.activeConversations === 2 && rec2.counts.activeCompactions === 1 && rec2.updatedAt >= Date.now() - 1_000)
    await h2.stop()
    transition()
    await assert.rejects(fsp.readFile(file2))

    // 3. Write failure recovery
    const dir3 = path.join(useTempDir(t, 'helmx-activity-hb3-'), 'failure')
    const file3 = hubActivityFilePath(dir3)
    const failures: unknown[] = []
    const h3 = startActivityHeartbeat({ file: file3, port: 3202, snapshot: () => ({ ...IDLE }), subscribeBusyEntered: () => () => undefined, intervalMs: 60, onWriteError: (e) => { failures.push(e) } })
    t.onTestFinished(() => h3.stop())
    await fsp.rm(dir3, { recursive: true, force: true })
    await fsp.writeFile(dir3, 'occupied by a file')
    await waitFor(() => failures.length > 0, { timeoutMs: 5_000 })
    await fsp.rm(dir3, { force: true })
    await waitFor(async () => parseFile(file3).then(() => true, () => false), { timeoutMs: 5_000 })
    await h3.stop()
  })
})
