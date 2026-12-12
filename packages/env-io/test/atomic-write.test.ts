import { describe, it, vi } from 'vitest'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  RENAME_BUSY_INITIAL_POLL_MS,
  RENAME_BUSY_MAX_POLL_MS,
  RENAME_BUSY_TOTAL_MS,
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteJson,
  swapDirectoryAtomically,
  writeHostFileAtomically,
} from '../src/index.js'

const isPosix = process.platform !== 'win32'

function makeTempDir(): string {
  return fs.mkdtempSync(join(tmpdir(), 'helmx-env-io-atomic-'))
}

function errnoError(code: string, message = `simulated system error (${code})`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, errno: -4048, syscall: 'rename' })
}

async function assertNoTmpLeftovers(dir: string): Promise<void> {
  const tmps = (await fsp.readdir(dir)).filter((name) => name.includes('.tmp'))
  assert.deepEqual(tmps, [], `must not leave temporary files behind: ${tmps.join(', ')}`)
}

describe('env-io atomic-write: unified atomic write primitives (fsync + 0600 + bounded rename retry)', () => {
  it('atomicWriteFile writes content, defaults to 0600, creates missing directories, and leaves no tmp files', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'deep', 'nested', 'target.txt')
      await atomicWriteFile(target, 'hello 世界')
      assert.equal(await fsp.readFile(target, 'utf8'), 'hello 世界')
      if (isPosix) {
        const mode = (await fsp.stat(target)).mode & 0o777
        assert.equal(mode, 0o600, `default mode must be 0600, got ${mode.toString(8)}`)
      }
      // Overwrite in place: the rename flip replaces the previous content atomically.
      await atomicWriteFile(target, 'second')
      assert.equal(await fsp.readFile(target, 'utf8'), 'second')
      await assertNoTmpLeftovers(join(dir, 'deep', 'nested'))
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFile honors an explicit mode override', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'shared.txt')
      await atomicWriteFile(target, 'shared', { mode: 0o644 })
      assert.equal(await fsp.readFile(target, 'utf8'), 'shared')
      if (isPosix) {
        assert.equal((await fsp.stat(target)).mode & 0o777, 0o644)
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteJson persists deterministic 2-space JSON with a trailing newline', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'record.json')
      await atomicWriteJson(target, { b: 1, a: 'x' })
      assert.equal(await fsp.readFile(target, 'utf8'), '{\n  "b": 1,\n  "a": "x"\n}\n')
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFileSync (compiler hot path) handles strings and binaries with 0600 default and no tmp leftovers', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'artifact.mjs')
      atomicWriteFileSync(target, 'export const x = 1;\n')
      assert.equal(await fsp.readFile(target, 'utf8'), 'export const x = 1;\n')
      if (isPosix) {
        assert.equal((await fsp.stat(target)).mode & 0o777, 0o600)
      }
      const bin = join(dir, 'artifact.mjs.gz')
      atomicWriteFileSync(bin, new Uint8Array([1, 2, 3, 0xff]))
      assert.deepEqual(new Uint8Array(await fsp.readFile(bin)), new Uint8Array([1, 2, 3, 0xff]))
      atomicWriteFileSync(target, 'replaced')
      assert.equal(await fsp.readFile(target, 'utf8'), 'replaced')
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFile retries transient EPERM/EACCES/EBUSY rename locks and commits cleanly', async () => {
    const realRename = fsp.rename.bind(fsp)
    let attempts = 0
    const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      attempts += 1
      if (attempts === 1) throw errnoError('EPERM')
      if (attempts === 2) throw errnoError('EACCES')
      if (attempts === 3) throw errnoError('EBUSY')
      return realRename(...args)
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'config.json')
      await fsp.writeFile(target, '{"old":true}\n', 'utf8')
      await atomicWriteFile(target, '{"new":true}\n')
      assert.equal(await fsp.readFile(target, 'utf8'), '{"new":true}\n')
      assert.equal(stub.mock.calls.length, 4)
      await assertNoTmpLeftovers(dir)
    } finally {
      stub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('beforeRename final-commit guard runs after every write await and right before the rename: throwing keeps the old target and removes the temp', async () => {
    const realOpen = fsp.open.bind(fsp)
    const events: string[] = []
    // Flip the host into a non-writable state when the temp handle closes — the last await before the rename —
    // so only a checkpoint at the rename itself can observe it.
    let hostClosed = false
    const openStub = vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await realOpen(...args)
      const realClose = handle.close.bind(handle)
      handle.close = async () => {
        await realClose()
        events.push('close')
        hostClosed = true
      }
      return handle
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'config.json')
      await fsp.writeFile(target, '{"old":true}\n', 'utf8')
      await assert.rejects(
        atomicWriteFile(target, '{"new":true}\n', {
          beforeRename: () => {
            events.push('beforeRename')
            if (hostClosed) throw new Error('host closed before commit')
          },
        }),
        /host closed before commit/,
      )
      assert.deepEqual(events, ['close', 'beforeRename'], 'the guard runs after the temp handle closed, immediately before the rename')
      assert.equal(await fsp.readFile(target, 'utf8'), '{"old":true}\n', 'the old target is untouched')
      await assertNoTmpLeftovers(dir)
    } finally {
      openStub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('beforeRename is consulted before every transient-lock rename attempt; a late veto after a retried EPERM still commits nothing', async () => {
    const realRename = fsp.rename.bind(fsp)
    let attempts = 0
    const renameStub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      attempts += 1
      if (attempts === 1) throw errnoError('EPERM')
      return realRename(...args)
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'config.json')
      await fsp.writeFile(target, '{"old":true}\n', 'utf8')
      let checks = 0
      await atomicWriteFile(target, '{"new":true}\n', {
        beforeRename: () => {
          checks += 1
        },
      })
      assert.equal(checks, 2, 'one guard consultation per rename attempt (initial + retry)')
      assert.equal(await fsp.readFile(target, 'utf8'), '{"new":true}\n')

      // Veto on the retry attempt: the first rename already failed transiently, so nothing was committed.
      await fsp.writeFile(target, '{"first":true}\n', 'utf8')
      attempts = 0
      checks = 0
      await assert.rejects(
        atomicWriteFile(target, '{"second":true}\n', {
          beforeRename: () => {
            checks += 1
            if (checks === 2) throw new Error('vetoed on retry')
          },
        }),
        /vetoed on retry/,
      )
      assert.equal(checks, 2)
      assert.equal(renameStub.mock.calls.length, 3, 'the vetoed retry attempt never reached fsp.rename')
      assert.equal(await fsp.readFile(target, 'utf8'), '{"first":true}\n', 'a vetoed retry leaves the target untouched')
      await assertNoTmpLeftovers(dir)
    } finally {
      renameStub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFileSync honours beforeRename the same way: a throwing guard keeps the target and removes the temp', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'config.json')
      await fsp.writeFile(target, 'old\n', 'utf8')
      assert.throws(() => atomicWriteFileSync(target, 'new\n', { beforeRename: () => { throw new Error('sync veto') } }), /sync veto/)
      assert.equal(await fsp.readFile(target, 'utf8'), 'old\n')
      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFile bounded exhaustion on persistent EPERM: preserves code, attaches diagnostics, cleans tmp, keeps old value intact', async () => {
    assert.equal(RENAME_BUSY_TOTAL_MS, 1_500)
    assert.equal(RENAME_BUSY_INITIAL_POLL_MS, 5)
    assert.equal(RENAME_BUSY_MAX_POLL_MS, 50)
    const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      void args
      throw errnoError('EPERM', 'EPERM: operation not permitted, rename')
    })
    const dir = makeTempDir()
    const retry = { totalMs: 80, initialPollMs: 2, maxPollMs: 10 }
    const startedAt = Date.now()
    try {
      const target = join(dir, 'config.json')
      await fsp.writeFile(target, '{"stable":true}\n', 'utf8')
      let failure: NodeJS.ErrnoException | undefined
      await assert.rejects(
        atomicWriteFile(target, '{"stable":false}\n', { retry }),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          failure = err as NodeJS.ErrnoException
          return (
            failure.code === 'EPERM' &&
            err.message.includes('rename target transiently locked') &&
            err.message.includes('still failed after')
          )
        },
      )
      assert.ok(failure !== undefined)
      const waited = Date.now() - startedAt
      assert.ok(waited >= retry.totalMs, `should perform bounded backoff over the configured budget before failing, actual ${waited}ms`)
      assert.ok(waited < 10_000, `backoff must be bounded and converge quickly, actual ${waited}ms`)
      // The budget is wall-clock time, never an attempt count: the loop must give up only at the first
      // attempt at/after the deadline. How many attempts fit depends on the host timer (Node on Windows fires
      // `setTimeout` at ~15ms granularity, so ~7 attempts fit in 80ms versus ~11 on Linux) and on CI load,
      // so the count itself is not a contract; the exhaustion time the retry loop reports is.
      const calls = stub.mock.calls.length
      assert.ok(calls >= 2, `must retry at least once before the budget expires, actual ${calls} calls`)
      const exhausted = /still failed after (\d+) retries \/ (\d+)ms\)$/.exec(failure.message)
      assert.ok(exhausted !== null, `diagnostics must report retries and elapsed time, got: ${failure.message}`)
      assert.equal(Number(exhausted[1]), calls - 1, 'reported retry count must match the observed attempts')
      assert.ok(Number(exhausted[2]) >= retry.totalMs, `must keep retrying until the budget is exhausted, gave up after ${exhausted[2]}ms`)
      assert.equal(await fsp.readFile(target, 'utf8'), '{"stable":true}\n')
      await assertNoTmpLeftovers(dir)
    } finally {
      stub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFile fails immediately on non-retryable rename errors without retries', async () => {
    const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      void args
      throw errnoError('EXDEV', 'cross-device link not permitted')
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'config.json')
      await assert.rejects(
        atomicWriteFile(target, 'abc'),
        (err: unknown) =>
          err instanceof Error &&
          (err as NodeJS.ErrnoException).code === 'EXDEV' &&
          !err.message.includes('still failed after'),
      )
      assert.equal(stub.mock.calls.length, 1)
      await assertNoTmpLeftovers(dir)
    } finally {
      stub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFileSync retries transient EBUSY via synchronous Atomics.wait backoff and still commits', async () => {
    const realRenameSync = fs.renameSync.bind(fs)
    let attempts = 0
    const stub = vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      attempts += 1
      if (attempts === 1) throw errnoError('EBUSY')
      return realRenameSync(...args)
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'bundle.mjs')
      atomicWriteFileSync(target, 'sync-hot-path')
      assert.equal(await fsp.readFile(target, 'utf8'), 'sync-hot-path')
      assert.equal(stub.mock.calls.length, 2)
      await assertNoTmpLeftovers(dir)
    } finally {
      stub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('atomicWriteFileSync propagates the original error and cleans the temp file on non-retryable failure', async () => {
    const boom = errnoError('EIO', 'simulated disk I/O error')
    const stub = vi.spyOn(fs, 'renameSync').mockImplementation((...args: Parameters<typeof fs.renameSync>) => {
      void args
      throw boom
    })
    const dir = makeTempDir()
    try {
      const target = join(dir, 'bundle.mjs')
      assert.throws(() => atomicWriteFileSync(target, 'payload'), (err: unknown) => err === boom)
      assert.equal(stub.mock.calls.length, 1)
      assert.equal(fs.existsSync(target), false, 'failed write must not leave a target behind')
      await assertNoTmpLeftovers(dir)
    } finally {
      stub.mockRestore()
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('mode preserve keeps existing file permissions and uses OS umask for new files, while default stays 0600', async () => {
    const dir = makeTempDir()
    try {
      const existing = join(dir, 'script.sh')
      await fsp.writeFile(existing, '#!/bin/sh\necho old\n', { mode: 0o755 })
      if (isPosix) {
        await fsp.chmod(existing, 0o755)
      }
      await atomicWriteFile(existing, '#!/bin/sh\necho new\n', { mode: 'preserve' })
      assert.equal(await fsp.readFile(existing, 'utf8'), '#!/bin/sh\necho new\n')
      if (isPosix) {
        const mode = (await fsp.stat(existing)).mode & 0o777
        assert.equal(mode, 0o755, `preserve mode must retain 0755, got ${mode.toString(8)}`)
      }

      const freshDefault = join(dir, 'secret.json')
      await atomicWriteFile(freshDefault, '{"k":"v"}')
      if (isPosix) {
        const mode = (await fsp.stat(freshDefault)).mode & 0o777
        assert.equal(mode, 0o600, `default mode must remain 0600, got ${mode.toString(8)}`)
      }

      const freshWorkspace = join(dir, 'workspace-new.txt')
      const probe = join(dir, 'umask-probe.txt')
      await fsp.writeFile(probe, 'x', { mode: 0o666 })
      await atomicWriteFile(freshWorkspace, 'hello', { mode: 'preserve' })
      if (isPosix) {
        const expectedMode = (await fsp.stat(probe)).mode & 0o777
        const actualMode = (await fsp.stat(freshWorkspace)).mode & 0o777
        assert.equal(actualMode, expectedMode, `preserve on new file should follow OS umask (${expectedMode.toString(8)}), got ${actualMode.toString(8)}`)
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('followSymlinks writes through existing and dangling symlinks without replacing the symlink entry', async () => {
    const dir = makeTempDir()
    try {
      const realTarget = join(dir, 'real-target.txt')
      await fsp.writeFile(realTarget, 'before')
      const existingLink = join(dir, 'link-existing.txt')
      await fsp.symlink(realTarget, existingLink)
      await atomicWriteFile(existingLink, 'after-async', { mode: 'preserve', followSymlinks: true })
      assert.equal((await fsp.lstat(existingLink)).isSymbolicLink(), true, 'existing symlink itself must remain a symlink')
      assert.equal(await fsp.readFile(realTarget, 'utf8'), 'after-async')

      const danglingDest = join(dir, 'nested', 'created-via-dangling.txt')
      const danglingLink = join(dir, 'link-dangling.txt')
      await fsp.symlink(danglingDest, danglingLink)
      await atomicWriteFile(danglingLink, 'dangling-content', { mode: 'preserve', followSymlinks: true })
      assert.equal((await fsp.lstat(danglingLink)).isSymbolicLink(), true, 'dangling symlink itself must remain a symlink')
      assert.equal(await fsp.readFile(danglingDest, 'utf8'), 'dangling-content')

      // Sync variant with followSymlinks + preserve
      atomicWriteFileSync(existingLink, 'after-sync', { mode: 'preserve', followSymlinks: true })
      assert.equal((await fsp.lstat(existingLink)).isSymbolicLink(), true)
      assert.equal(await fsp.readFile(realTarget, 'utf8'), 'after-sync')

      await assertNoTmpLeftovers(dir)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('swapDirectoryAtomically swaps fresh/existing trees with rename retry, restores on failure, and honors formatRestoreError', async () => {
    const dir = makeTempDir()
    try {
      const target = join(dir, 'target')
      const staging1 = join(dir, 'staging-1')
      const backup1 = join(dir, 'backup-1')
      await fsp.mkdir(staging1)
      await fsp.writeFile(join(staging1, 'v.txt'), 'v1')

      // 1. Fresh swap (no existing target)
      await swapDirectoryAtomically(staging1, target, backup1)
      assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v1')
      assert.equal(fs.existsSync(backup1), false)

      // 2. Replace existing target with transient EPERM on rename -> retries via renameAtomically and removes backup
      const staging2 = join(dir, 'staging-2')
      const backup2 = join(dir, 'backup-2')
      await fsp.mkdir(staging2)
      await fsp.writeFile(join(staging2, 'v.txt'), 'v2')
      const realRename = fsp.rename.bind(fsp)
      let epermInjected = false
      const stub = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
        if (!epermInjected) {
          epermInjected = true
          throw errnoError('EPERM')
        }
        return realRename(...args)
      })
      try {
        await swapDirectoryAtomically(staging2, target, backup2)
      } finally {
        stub.mockRestore()
      }
      assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v2')
      assert.equal(fs.existsSync(backup2), false)

      // 3. Swap failure restores previous target and rethrows original error
      const staging3 = join(dir, 'staging-3')
      const backup3 = join(dir, 'backup-3')
      await fsp.mkdir(staging3)
      await fsp.writeFile(join(staging3, 'v.txt'), 'v3')
      let call = 0
      await assert.rejects(
        swapDirectoryAtomically(staging3, target, backup3, {
          async rename(src, dest) {
            call += 1
            if (call === 2) throw new Error('swap boom')
            await realRename(src, dest)
          },
        }),
        /swap boom/,
      )
      assert.equal(await fsp.readFile(join(target, 'v.txt'), 'utf8'), 'v2')
      assert.equal(fs.existsSync(backup3), false)

      // 4. Both swap and restore fail -> invokes formatRestoreError with both errors & backupDir
      let call4 = 0
      await assert.rejects(
        swapDirectoryAtomically(staging3, target, backup3, {
          async rename(src, dest) {
            call4 += 1
            if (call4 === 2) throw new Error('commit failed')
            if (call4 === 3) throw new Error('restore failed')
            await realRename(src, dest)
          },
          formatRestoreError: ({ swapError, restoreError, backupDir }) =>
            new Error(`custom: ${(swapError as Error).message} | ${(restoreError as Error).message} | ${backupDir}`),
        }),
        new RegExp(`custom: commit failed \\| restore failed \\| ${backup3.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      )
      assert.equal(await fsp.readFile(join(backup3, 'v.txt'), 'utf8'), 'v2')
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('writeHostFileAtomically: preserves mode, follows symlinks, maps EISDIR/ELOOP/aborted cleanly', async () => {
    const dir = makeTempDir()
    try {
      const nested = join(dir, 'sub', 'new.txt')
      const okRes = await writeHostFileAtomically(nested, 'hello')
      assert.deepEqual(okRes, { ok: true, value: undefined })
      assert.equal(await fsp.readFile(nested, 'utf8'), 'hello')

      if (isPosix) {
        const script = join(dir, 'tool.sh')
        await fsp.writeFile(script, '#!/bin/sh\necho 1\n')
        await fsp.chmod(script, 0o755)
        const modeRes = await writeHostFileAtomically(script, '#!/bin/sh\necho 2\n')
        assert.deepEqual(modeRes, { ok: true, value: undefined })
        assert.equal((await fsp.stat(script)).mode & 0o777, 0o755)

        const target = join(dir, 'real.txt')
        const link = join(dir, 'link.txt')
        await fsp.symlink(target, link)
        const linkRes = await writeHostFileAtomically(link, 'through')
        assert.deepEqual(linkRes, { ok: true, value: undefined })
        assert.equal((await fsp.lstat(link)).isSymbolicLink(), true)
        assert.equal(await fsp.readFile(target, 'utf8'), 'through')

        const loopA = join(dir, 'loop-a')
        const loopB = join(dir, 'loop-b')
        await fsp.symlink(loopB, loopA)
        await fsp.symlink(loopA, loopB)
        const loopRes = await writeHostFileAtomically(loopA, 'cycle')
        assert.equal(loopRes.ok, false)
        if (!loopRes.ok) assert.equal(loopRes.error.code, 'invalid')
      }

      const subdir = join(dir, 'as-dir')
      await fsp.mkdir(subdir)
      const dirRes = await writeHostFileAtomically(subdir, 'nope')
      assert.equal(dirRes.ok, false)
      if (!dirRes.ok) assert.equal(dirRes.error.code, 'is_directory')

      const ac = new AbortController()
      ac.abort()
      const abortedPath = join(dir, 'aborted.txt')
      const abortRes = await writeHostFileAtomically(abortedPath, 'nope', { signal: ac.signal })
      assert.equal(abortRes.ok, false)
      if (!abortRes.ok) {
        assert.equal(abortRes.error.code, 'aborted')
        assert.equal(abortRes.error.message, 'aborted')
        assert.equal(abortRes.error.path, abortedPath)
      }
      const customAbortRes = await writeHostFileAtomically(abortedPath, 'nope', {
        signal: ac.signal,
        abortedMessage: 'Operation aborted',
        includeAbortName: true,
      })
      assert.equal(customAbortRes.ok, false)
      if (!customAbortRes.ok) {
        assert.equal(customAbortRes.error.code, 'aborted')
        assert.equal(customAbortRes.error.message, 'Operation aborted')
        assert.equal(customAbortRes.error.path, abortedPath)
      }
      assert.equal(fs.existsSync(abortedPath), false)
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })
})
