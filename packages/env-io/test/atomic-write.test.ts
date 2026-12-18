import { useTempDir } from '@helmx/test-kit/node'
import { describe, it, vi, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { join } from 'node:path'
import {
  RENAME_BUSY_INITIAL_POLL_MS, RENAME_BUSY_MAX_POLL_MS, RENAME_BUSY_TOTAL_MS,
  atomicWriteFile, atomicWriteFileSync, atomicWriteJson,
  swapDirectoryAtomically, writeHostFileAtomically, writeHostFileCas,
} from '../src/index.js'
import { assertNoTmpLeftovers, assertPosixMode, errnoError, escapeRegExp, isPosix } from './helpers/fs-fixtures.js'

const renameErr = (code: string, message = `simulated system error (${code})`) =>
  errnoError(code, message, { errno: -4048, syscall: 'rename' })

function spyCleanup<T extends { mockRestore: () => void }>(t: TestContext, spy: T): T {
  t.onTestFinished(() => spy.mockRestore())
  return spy
}

describe('env-io atomic-write: unified atomic write primitives (fsync + 0600 + bounded rename retry)', () => {
  it('atomicWriteFile writes content, defaults to 0600, honors mode override, creates missing dirs, and leaves no tmp files', async (t) => {
    const dir = useTempDir(t)
    const target = join(dir, 'deep', 'nested', 'target.txt')
    await atomicWriteFile(target, 'hello 世界')
    assert.equal(await fsp.readFile(target, 'utf8'), 'hello 世界')
    await assertPosixMode(target, 0o600)
    await atomicWriteFile(target, 'second')
    assert.equal(await fsp.readFile(target, 'utf8'), 'second')
    await assertNoTmpLeftovers(join(dir, 'deep', 'nested'))

    const shared = join(dir, 'shared.txt')
    await atomicWriteFile(shared, 'shared', { mode: 0o644 })
    assert.equal(await fsp.readFile(shared, 'utf8'), 'shared')
    await assertPosixMode(shared, 0o644)
  })

  it('atomicWriteJson and atomicWriteFileSync persist deterministically with 0600 default and no tmp leftovers', async (t) => {
    const dir = useTempDir(t)
    const jsonTarget = join(dir, 'record.json')
    await atomicWriteJson(jsonTarget, { b: 1, a: 'x' })
    assert.equal(await fsp.readFile(jsonTarget, 'utf8'), '{\n  "b": 1,\n  "a": "x"\n}\n')

    const artifact = join(dir, 'artifact.mjs')
    atomicWriteFileSync(artifact, 'export const x = 1;\n')
    assert.equal(await fsp.readFile(artifact, 'utf8'), 'export const x = 1;\n')
    await assertPosixMode(artifact, 0o600)
    const bin = join(dir, 'artifact.mjs.gz')
    atomicWriteFileSync(bin, new Uint8Array([1, 2, 3, 0xff]))
    assert.deepEqual(new Uint8Array(await fsp.readFile(bin)), new Uint8Array([1, 2, 3, 0xff]))
    atomicWriteFileSync(artifact, 'replaced')
    assert.equal(await fsp.readFile(artifact, 'utf8'), 'replaced')
    await assertNoTmpLeftovers(dir)
  })

  it('atomicWriteFile retries transient EPERM/EACCES/EBUSY rename locks and commits cleanly', async (t) => {
    const dir = useTempDir(t)
    const realRename = fsp.rename.bind(fsp)
    const transient = ['EPERM', 'EACCES', 'EBUSY']
    let attempts = 0
    const stub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => {
      const code = transient[attempts++]
      if (code) throw renameErr(code)
      return realRename(...args)
    }))
    const target = join(dir, 'config.json')
    await fsp.writeFile(target, '{"old":true}\n', 'utf8')
    await atomicWriteFile(target, '{"new":true}\n')
    assert.equal(await fsp.readFile(target, 'utf8'), '{"new":true}\n')
    assert.equal(stub.mock.calls.length, 4)
    await assertNoTmpLeftovers(dir)
  })

  it('beforeRename runs after temp close, before every rename retry, and vetoes commit in async and sync variants', async (t) => {
    const dir = useTempDir(t)
    const realOpen = fsp.open.bind(fsp)
    const events: string[] = []
    let hostClosed = false
    const openStub = spyCleanup(t, vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args)
      const realClose = handle.close.bind(handle)
      handle.close = async () => { await realClose(); events.push('close'); hostClosed = true }
      return handle
    }))
    const target = join(dir, 'config.json')
    await fsp.writeFile(target, '{"old":true}\n', 'utf8')
    await assert.rejects(atomicWriteFile(target, '{"new":true}\n', { beforeRename: () => { events.push('beforeRename'); if (hostClosed) throw new Error('host closed before commit') } }), /host closed before commit/)
    openStub.mockRestore()
    assert.deepEqual([events, await fsp.readFile(target, 'utf8')], [['close', 'beforeRename'], '{"old":true}\n'])
    await assertNoTmpLeftovers(dir)

    const realRename = fsp.rename.bind(fsp)
    let [attempts, checks] = [0, 0]
    const renameStub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => (++attempts === 1 ? Promise.reject(renameErr('EPERM')) : realRename(...args))))
    await atomicWriteFile(target, '{"new":true}\n', { beforeRename: () => { checks += 1 } })
    assert.deepEqual([checks, await fsp.readFile(target, 'utf8')], [2, '{"new":true}\n'])

    await fsp.writeFile(target, '{"first":true}\n', 'utf8')
    attempts = 0
    checks = 0
    await assert.rejects(atomicWriteFile(target, '{"second":true}\n', { beforeRename: () => { if (++checks === 2) throw new Error('vetoed on retry') } }), /vetoed on retry/)
    assert.deepEqual([checks, renameStub.mock.calls.length, await fsp.readFile(target, 'utf8')], [2, 3, '{"first":true}\n'])
    renameStub.mockRestore()

    assert.throws(() => atomicWriteFileSync(target, 'new\n', { beforeRename: () => { throw new Error('sync veto') } }), /sync veto/)
    assert.equal(await fsp.readFile(target, 'utf8'), '{"first":true}\n')
    await assertNoTmpLeftovers(dir)
  })

  it('atomicWriteFile bounded exhaustion on persistent EPERM and fail-fast on non-retryable EXDEV', async (t) => {
    assert.deepEqual([RENAME_BUSY_TOTAL_MS, RENAME_BUSY_INITIAL_POLL_MS, RENAME_BUSY_MAX_POLL_MS], [1_500, 5, 50])
    const dir = useTempDir(t)
    const stub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async () => { throw renameErr('EPERM', 'EPERM: operation not permitted, rename') }))
    const retry = { totalMs: 80, initialPollMs: 2, maxPollMs: 10 }
    const target = join(dir, 'config.json')
    await fsp.writeFile(target, '{"stable":true}\n', 'utf8')
    const startedAt = Date.now()
    let failure: NodeJS.ErrnoException | undefined
    await assert.rejects(atomicWriteFile(target, '{"stable":false}\n', { retry }), (err: unknown) => {
      assert.ok(err instanceof Error)
      failure = err as NodeJS.ErrnoException
      return failure.code === 'EPERM' && err.message.includes('rename target transiently locked') && err.message.includes('still failed after')
    })
    const waited = Date.now() - startedAt
    const calls = stub.mock.calls.length
    const exhausted = /still failed after (\d+) retries \/ (\d+)ms\)$/.exec(failure!.message)
    assert.ok(waited >= retry.totalMs && waited < 10_000 && calls >= 2 && exhausted !== null && Number(exhausted[1]) === calls - 1 && Number(exhausted[2]) >= retry.totalMs)
    assert.equal(await fsp.readFile(target, 'utf8'), '{"stable":true}\n')
    await assertNoTmpLeftovers(dir)
    stub.mockRestore()

    const exdevStub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async () => { throw renameErr('EXDEV', 'cross-device link not permitted') }))
    await assert.rejects(atomicWriteFile(target, 'abc'), (e: unknown) => e instanceof Error && (e as NodeJS.ErrnoException).code === 'EXDEV' && !e.message.includes('still failed after'))
    assert.equal(exdevStub.mock.calls.length, 1)
    await assertNoTmpLeftovers(dir)
  })

  it('atomicWriteFileSync retries transient EBUSY and fails fast on non-retryable EIO while cleaning temp files', async (t) => {
    const dir = useTempDir(t)
    const realRenameSync = fs.renameSync.bind(fs)
    let attempts = 0
    const retryStub = spyCleanup(t, vi.spyOn(fs, 'renameSync').mockImplementation((...args) => { if (++attempts === 1) throw renameErr('EBUSY'); return realRenameSync(...args) }))
    const target = join(dir, 'bundle.mjs')
    atomicWriteFileSync(target, 'sync-hot-path')
    assert.deepEqual([await fsp.readFile(target, 'utf8'), retryStub.mock.calls.length], ['sync-hot-path', 2])
    retryStub.mockRestore()

    const boom = renameErr('EIO', 'simulated disk I/O error')
    const failStub = spyCleanup(t, vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw boom }))
    const failedTarget = join(dir, 'failed.mjs')
    assert.throws(() => atomicWriteFileSync(failedTarget, 'payload'), (e: unknown) => e === boom)
    assert.deepEqual([failStub.mock.calls.length, fs.existsSync(failedTarget)], [1, false])
    await assertNoTmpLeftovers(dir)
  })

  it('mode preserve retains existing perms / OS umask and followSymlinks writes through existing and dangling links', async (t) => {
    const dir = useTempDir(t)
    const existing = join(dir, 'script.sh')
    await fsp.writeFile(existing, '#!/bin/sh\necho old\n', { mode: 0o755 })
    if (isPosix) await fsp.chmod(existing, 0o755)
    await atomicWriteFile(existing, '#!/bin/sh\necho new\n', { mode: 'preserve' })
    assert.equal(await fsp.readFile(existing, 'utf8'), '#!/bin/sh\necho new\n')
    await assertPosixMode(existing, 0o755)

    const freshDefault = join(dir, 'secret.json')
    await atomicWriteFile(freshDefault, '{"k":"v"}')
    await assertPosixMode(freshDefault, 0o600)

    const freshWorkspace = join(dir, 'workspace-new.txt')
    const probe = join(dir, 'umask-probe.txt')
    await fsp.writeFile(probe, 'x', { mode: 0o666 })
    await atomicWriteFile(freshWorkspace, 'hello', { mode: 'preserve' })
    if (isPosix) await assertPosixMode(freshWorkspace, (await fsp.stat(probe)).mode & 0o777)

    const realTarget = join(dir, 'real-target.txt')
    await fsp.writeFile(realTarget, 'before')
    const existingLink = join(dir, 'link-existing.txt')
    await fsp.symlink(realTarget, existingLink)
    await atomicWriteFile(existingLink, 'after-async', { mode: 'preserve', followSymlinks: true })
    assert.equal((await fsp.lstat(existingLink)).isSymbolicLink(), true)
    assert.equal(await fsp.readFile(realTarget, 'utf8'), 'after-async')

    const danglingDest = join(dir, 'nested', 'created-via-dangling.txt')
    const danglingLink = join(dir, 'link-dangling.txt')
    await fsp.symlink(danglingDest, danglingLink)
    await atomicWriteFile(danglingLink, 'dangling-content', { mode: 'preserve', followSymlinks: true })
    assert.equal((await fsp.lstat(danglingLink)).isSymbolicLink(), true)
    assert.equal(await fsp.readFile(danglingDest, 'utf8'), 'dangling-content')

    atomicWriteFileSync(existingLink, 'after-sync', { mode: 'preserve', followSymlinks: true })
    assert.equal((await fsp.lstat(existingLink)).isSymbolicLink(), true)
    assert.equal(await fsp.readFile(realTarget, 'utf8'), 'after-sync')
    await assertNoTmpLeftovers(dir)
  })

  it('swapDirectoryAtomically swaps fresh/existing trees with rename retry, restores on failure, and honors formatRestoreError', async (t) => {
    const dir = useTempDir(t)
    const target = join(dir, 'target')
    const mkStage = async (n: number) => {
      const s = join(dir, `staging-${n}`)
      await fsp.mkdir(s)
      await fsp.writeFile(join(s, 'v.txt'), `v${n}`)
      return [s, join(dir, `backup-${n}`)] as const
    }

    const [s1, b1] = await mkStage(1)
    await swapDirectoryAtomically(s1, target, b1)
    assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v1')
    assert.equal(fs.existsSync(b1), false)

    const [s2, b2] = await mkStage(2)
    const realRename = fsp.rename.bind(fsp)
    let injected = false
    const stub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async (...args) => {
      if (!injected) { injected = true; throw renameErr('EPERM') }
      return realRename(...args)
    }))
    await swapDirectoryAtomically(s2, target, b2)
    stub.mockRestore()
    assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v2')
    assert.equal(fs.existsSync(b2), false)

    const [s3, b3] = await mkStage(3)
    let call = 0
    await assert.rejects(
      swapDirectoryAtomically(s3, target, b3, { async rename(src, dest) { if (++call === 2) throw new Error('swap boom'); await realRename(src, dest) } }),
      /swap boom/,
    )
    assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v2')
    assert.equal(fs.existsSync(b3), false)

    let call4 = 0
    await assert.rejects(
      swapDirectoryAtomically(s3, target, b3, {
        async rename(src, dest) {
          call4 += 1
          if (call4 === 2) throw new Error('commit failed')
          if (call4 === 3) throw new Error('restore failed')
          await realRename(src, dest)
        },
        formatRestoreError: ({ swapError, restoreError, backupDir }) => new Error(`custom: ${(swapError as Error).message} | ${(restoreError as Error).message} | ${backupDir}`),
      }),
      new RegExp(`custom: commit failed \\| restore failed \\| ${escapeRegExp(b3)}`),
    )
    assert.equal(await fsp.readFile(join(b3, 'v.txt'), 'utf8'), 'v2')
  })

  it('guarded replacement rechecks the compared bytes after staging and on a rename retry', async (t) => {
    const dir = useTempDir(t)
    const target = join(dir, 'note.md')
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    await fsp.writeFile(target, 'compared')
    const realOpen = fsp.open.bind(fsp)
    const openStub = spyCleanup(t, vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args)
      if (args[1] === 'w') await fsp.writeFile(target, 'edited during staging')
      return handle
    }))
    assert.deepEqual(await writeHostFileCas(target, 'mine', hash('compared')), {
      ok: true, value: { written: false, actualSha256: hash('edited during staging') },
    })
    openStub.mockRestore()

    const renameStub = spyCleanup(t, vi.spyOn(fsp, 'rename').mockImplementation(async () => {
      await fsp.writeFile(target, 'edited before retry')
      throw renameErr('EBUSY')
    }))
    assert.deepEqual(await writeHostFileCas(target, 'mine', hash('edited during staging')), {
      ok: true, value: { written: false, actualSha256: hash('edited before retry') },
    })
    assert.equal(renameStub.mock.calls.length, 1)
    assert.equal(await fsp.readFile(target, 'utf8'), 'edited before retry')
    renameStub.mockRestore()
    await assertNoTmpLeftovers(dir)
  })

  it('writeHostFileAtomically: preserves mode, follows symlinks, maps EISDIR/ELOOP/aborted cleanly', async (t) => {
    const dir = useTempDir(t)
    const nested = join(dir, 'sub', 'new.txt')
    assert.deepEqual(await writeHostFileAtomically(nested, 'hello'), { ok: true, value: undefined })
    assert.equal(await fsp.readFile(nested, 'utf8'), 'hello')

    if (isPosix) {
      const script = join(dir, 'tool.sh')
      await fsp.writeFile(script, '#!/bin/sh\necho 1\n')
      await fsp.chmod(script, 0o755)
      assert.deepEqual(await writeHostFileAtomically(script, '#!/bin/sh\necho 2\n'), { ok: true, value: undefined })
      await assertPosixMode(script, 0o755)

      const target = join(dir, 'real.txt')
      const link = join(dir, 'link.txt')
      await fsp.symlink(target, link)
      assert.deepEqual(await writeHostFileAtomically(link, 'through'), { ok: true, value: undefined })
      assert.equal((await fsp.lstat(link)).isSymbolicLink(), true)
      assert.equal(await fsp.readFile(target, 'utf8'), 'through')

      const [loopA, loopB] = [join(dir, 'loop-a'), join(dir, 'loop-b')]
      await fsp.symlink(loopB, loopA)
      await fsp.symlink(loopA, loopB)
      const loopRes = await writeHostFileAtomically(loopA, 'cycle')
      assert.ok(!loopRes.ok && loopRes.error.code === 'invalid')
    }

    const subdir = join(dir, 'as-dir')
    await fsp.mkdir(subdir)
    const dirRes = await writeHostFileAtomically(subdir, 'nope')
    assert.ok(!dirRes.ok && dirRes.error.code === 'is_directory')

    const ac = new AbortController()
    ac.abort()
    const abortedPath = join(dir, 'aborted.txt')
    const abortRes = await writeHostFileAtomically(abortedPath, 'nope', { signal: ac.signal })
    assert.ok(!abortRes.ok && abortRes.error.code === 'aborted' && abortRes.error.message === 'aborted' && abortRes.error.path === abortedPath)
    const customAbortRes = await writeHostFileAtomically(abortedPath, 'nope', { signal: ac.signal, abortedMessage: 'Operation aborted', includeAbortName: true })
    assert.ok(!customAbortRes.ok && customAbortRes.error.code === 'aborted' && customAbortRes.error.message === 'Operation aborted' && customAbortRes.error.path === abortedPath)
    assert.equal(fs.existsSync(abortedPath), false)
  })
})
