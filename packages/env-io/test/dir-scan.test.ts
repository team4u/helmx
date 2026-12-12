/**
 * `openDirScanner` / `scanDirectory` (tolerant directory enumeration shared by the Hub local env and the
 * node daemon env):
 * - entries whose `lstat` fails for any reason (EINVAL like Windows `C:\DumpStack.log.tmp`, EACCES, EPERM,
 *   code-less errors) or that vanish (ENOENT) are skipped while every other entry (files, directories,
 *   symlinks) is still listed, paged in file-system order with `done` marking the end;
 * - only failures of the directory handle itself are reported: `opendir` errors map onto `FileError` codes
 *   (`not_found`, `not_directory`, `permission_denied`, `unknown`), a failing `read()` is terminal with the
 *   directory path, and closed readers / invalid page sizes yield `invalid`;
 * - `scanDirectory` lists through `readdir` in the SDK `listDir` order (libuv sorts names there, unlike `opendir`);
 * - aborts are honoured before open (without touching the filesystem), while opening (closing the handle),
 *   before and during a page (also while `lstat` is in flight).
 */
import assert from 'node:assert/strict'
import { lstat, mkdir, opendir, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import {
  classifyFileIoError,
  openDirScanner,
  scanDirectory,
  toDirScanFailure,
  type DirScanHandle,
  type DirScanIo,
} from '../src/dir-scan.js'

const errno = (code: string | null, target: string): NodeJS.ErrnoException =>
  Object.assign(new Error(code === null ? `no errno for ${target}` : `${code}: stat ${target}`), code === null ? {} : { code })

/** Six entries: two directories, two files, one directory symlink, one broken symlink. */
async function makeTree(root: string): Promise<void> {
  await mkdir(path.join(root, 'alpha'))
  await mkdir(path.join(root, 'beta'))
  await writeFile(path.join(root, 'DumpStack.log.tmp'), '', 'utf8')
  await writeFile(path.join(root, 'notes.txt'), 'hello', 'utf8')
  await symlink(path.join(root, 'alpha'), path.join(root, 'link'))
  await symlink(path.join(root, 'missing'), path.join(root, 'broken'))
}

/**
 * Real filesystem I/O except that `lstat` fails for the given entry names (`null` = error without errno code).
 * Probes are recorded so tests can assert that each enumerated entry is stat'ed exactly once.
 */
function ioFailingFor(failures: Record<string, string | null>): DirScanIo & { lstatCalls: string[] } {
  const lstatCalls: string[] = []
  return {
    opendir: (target) => opendir(target),
    readdir: (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => {
      lstatCalls.push(target)
      const failure = failures[path.basename(target)]
      if (failure === undefined) return lstat(target)
      throw errno(failure, target)
    },
    lstatCalls,
  }
}

interface Counters {
  closed: number
}

/** A scripted handle: `read` comes from the test, `close` is counted. */
const fakeHandle = (read: DirScanHandle['read'], counters: Counters): DirScanHandle => ({
  read,
  close: async () => {
    counters.closed += 1
  },
})

const ioWithHandle = (
  handle: DirScanHandle,
  lstatImpl: DirScanIo['lstat'] = (target) => lstat(target),
): DirScanIo => ({
  opendir: async () => handle,
  readdir: (target) => readdir(target, { withFileTypes: true }),
  lstat: lstatImpl,
})

test('entries whose lstat fails (EINVAL / EACCES / EPERM / no errno / ENOENT) are skipped and the rest are still listed', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)
  await mkdir(path.join(root, 'locked-dir'))

  const io = ioFailingFor({
    'DumpStack.log.tmp': 'EINVAL',
    'notes.txt': 'EACCES',
    'broken': null,
    'locked-dir': 'EPERM',
    'link': 'ENOENT',
  })
  const scanned = await scanDirectory(root, undefined, io)
  assert.ok(scanned.ok)
  assert.deepEqual(
    scanned.value.map((entry) => [entry.name, entry.kind, entry.path]).sort(),
    [
      ['alpha', 'directory', path.join(root, 'alpha')],
      ['beta', 'directory', path.join(root, 'beta')],
    ],
    'every readable entry is listed and every unreadable one is skipped, without failing the listing',
  )
  assert.equal(io.lstatCalls.length, 7, 'each enumerated entry is probed exactly once')

  // Plain I/O lists the same tree completely (the injection, not the tree, caused the skips above).
  const plain = await scanDirectory(root)
  assert.ok(plain.ok)
  assert.deepEqual(
    plain.value.map((entry) => [entry.name, entry.kind]).sort(),
    [
      ['DumpStack.log.tmp', 'file'],
      ['alpha', 'directory'],
      ['beta', 'directory'],
      ['broken', 'symlink'],
      ['link', 'symlink'],
      ['locked-dir', 'directory'],
      ['notes.txt', 'file'],
    ],
  )
})

test('paging continues where the previous page stopped and done marks the end; close is idempotent', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)

  const opened = await openDirScanner(root)
  assert.ok(opened.ok)
  const scanner = opened.value
  const names: string[] = []
  let done = false
  while (!done) {
    const page = await scanner.next(2)
    assert.ok(page.ok)
    assert.ok(page.value.entries.length <= 2)
    names.push(...page.value.entries.map((entry) => entry.name))
    done = page.value.done
  }
  assert.equal(names.length, 6)
  assert.equal(new Set(names).size, 6, 'no entry is repeated or dropped across pages')

  await scanner.close()
  await scanner.close()
  const closed = await scanner.next(1)
  assert.ok(!closed.ok)
  assert.equal(closed.error.code, 'invalid')
  assert.equal(closed.error.path, root)
})

test('invalid page sizes yield invalid without touching the handle', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  const opened = await openDirScanner(root)
  assert.ok(opened.ok)
  for (const maxEntries of [0, -1, 1.5, Number.NaN]) {
    const page = await opened.value.next(maxEntries)
    assert.ok(!page.ok)
    assert.equal(page.error.code, 'invalid')
    assert.equal(page.error.path, root)
  }
  await opened.value.close()
})

test('only the directory handle itself can fail: opendir errors map onto FileError codes, a failing read is terminal', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  const file = path.join(root, 'file.txt')
  await writeFile(file, 'x', 'utf8')

  const missing = await openDirScanner(path.join(root, 'missing'))
  assert.ok(!missing.ok)
  assert.equal(missing.error.code, 'not_found')
  assert.equal(missing.error.path, path.join(root, 'missing'))

  const notDir = await scanDirectory(file)
  assert.ok(!notDir.ok)
  assert.equal(notDir.error.code, 'not_directory')
  assert.equal(notDir.error.path, file)

  const denied = await openDirScanner(root, undefined, {
    opendir: async (target) => {
      throw errno('EACCES', target)
    },
    readdir: (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => lstat(target),
  })
  assert.ok(!denied.ok)
  assert.equal(denied.error.code, 'permission_denied')
  assert.equal(denied.error.message, `EACCES: stat ${root}`)
  assert.ok(denied.error.cause instanceof Error)

  const noErrno = await openDirScanner(root, undefined, {
    opendir: async () => {
      throw new Error('boom')
    },
    readdir: (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => lstat(target),
  })
  assert.ok(!noErrno.ok)
  assert.equal(noErrno.error.code, 'unknown')
  assert.equal(noErrno.error.message, 'boom')

  // A read failure of the handle ends the listing with the directory path; the failed page is not surfaced.
  const counters = { closed: 0 }
  let reads = 0
  const broken = await openDirScanner(
    root,
    undefined,
    ioWithHandle(
      fakeHandle(async () => {
        reads += 1
        if (reads === 1) return { name: 'entry' }
        throw errno('EIO', root)
      }, counters),
    ),
  )
  assert.ok(broken.ok)
  const failed = await broken.value.next(16)
  assert.ok(!failed.ok)
  assert.equal(failed.error.code, 'unknown')
  assert.equal(failed.error.path, root)
  assert.equal(reads, 2)
  await broken.value.close()
  assert.equal(counters.closed, 1)

  // scanDirectory lists through readdir instead: only a failing readdir (or abort) is reported, in SDK order.
  const sorted = await scanDirectory(root, undefined, {
    opendir: async (target) => opendir(target),
    readdir: async (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => lstat(target),
  })
  assert.ok(sorted.ok)
  const sdkOrder = await readdir(root, { withFileTypes: true })
  assert.deepEqual(
    sorted.value.map((entry) => entry.name),
    sdkOrder.map((dirent) => dirent.name),
    'scanDirectory returns entries exactly in readdir order (the SDK listDir order), not opendir order',
  )
  const scanFailed = await scanDirectory(root, undefined, {
    opendir: async (target) => opendir(target),
    readdir: async () => {
      throw errno('EIO', root)
    },
    lstat: async (target) => lstat(target),
  })
  assert.ok(!scanFailed.ok)
  assert.equal(scanFailed.error.code, 'unknown')
  assert.equal(scanFailed.error.path, root)
  assert.equal(counters.closed, 1, 'scanDirectory opens no handle, so nothing extra is closed')
})

test('aborts: before open nothing is touched, while opening the handle is closed, before and during a page they stop the scan', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)

  // Already aborted: the filesystem is never touched.
  const preAborted = new AbortController()
  preAborted.abort()
  let opens = 0
  const countingIo: DirScanIo = {
    opendir: async (target) => {
      opens += 1
      return opendir(target)
    },
    readdir: (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => lstat(target),
  }
  const before = await openDirScanner(root, preAborted.signal, countingIo)
  assert.ok(!before.ok)
  assert.equal(before.error.code, 'aborted')
  assert.equal(before.error.path, root)
  assert.equal(opens, 0)

  // Aborted while opendir is in flight: the handle is closed again and never handed out.
  const opening = new AbortController()
  const counters = { closed: 0 }
  const openedThenAborted = await openDirScanner(root, opening.signal, {
    opendir: async () => {
      opening.abort()
      return fakeHandle(async () => null, counters)
    },
    readdir: (target) => readdir(target, { withFileTypes: true }),
    lstat: async (target) => lstat(target),
  })
  assert.ok(!openedThenAborted.ok)
  assert.equal(openedThenAborted.error.code, 'aborted')
  assert.equal(counters.closed, 1, 'the handle opened before the abort is closed')

  // Aborted between pages: every later page reports the abort.
  const opened = await openDirScanner(root, undefined, countingIo)
  assert.ok(opened.ok)
  const late = new AbortController()
  late.abort()
  const latePage = await opened.value.next(16, late.signal)
  assert.ok(!latePage.ok)
  assert.equal(latePage.error.code, 'aborted')
  await opened.value.close()

  // Aborted right after the handle yielded an entry: observed before the entry's metadata is read.
  const midPage = new AbortController()
  const midOpened = await openDirScanner(
    root,
    undefined,
    ioWithHandle(
      fakeHandle(async () => {
        midPage.abort()
        return { name: 'alpha' }
      }, counters),
      async (target) => {
        throw new Error(`lstat must not run after the abort: ${target}`)
      },
    ),
  )
  assert.ok(midOpened.ok)
  const midPageResult = await midOpened.value.next(16, midPage.signal)
  assert.ok(!midPageResult.ok)
  assert.equal(midPageResult.error.code, 'aborted')
  assert.equal(midPageResult.error.path, root)
  await midOpened.value.close()

  // Aborted while lstat is in flight: surfaces as aborted instead of being counted as a skip.
  const inFlight = new AbortController()
  const inFlightOpened = await openDirScanner(
    root,
    undefined,
    ioWithHandle(
      fakeHandle(async () => ({ name: 'alpha' }), counters),
      async (target) => {
        inFlight.abort()
        throw errno('EIO', target)
      },
    ),
  )
  assert.ok(inFlightOpened.ok)
  const inFlightPage = await inFlightOpened.value.next(16, inFlight.signal)
  assert.ok(!inFlightPage.ok)
  assert.equal(inFlightPage.error.code, 'aborted')
  await inFlightOpened.value.close()
})

test('classifyFileIoError: maps errno table, optional AbortError name and ELOOP, path preference, and ignores prototype keys', async (t) => {
  const cases: Array<[string, string]> = [
    ['ABORT_ERR', 'aborted'],
    ['ENOENT', 'not_found'],
    ['EACCES', 'permission_denied'],
    ['EPERM', 'permission_denied'],
    ['ENOTDIR', 'not_directory'],
    ['EISDIR', 'is_directory'],
    ['EINVAL', 'invalid'],
    ['EIO', 'unknown'],
    ['toString', 'unknown'],
  ]
  for (const [errnoCode, expected] of cases) {
    const err = Object.assign(new Error(`${errnoCode}: boom`), { code: errnoCode, path: '/from-err' })
    const failure = classifyFileIoError(err, '/fallback')
    assert.equal(failure.code, expected, `errno=${errnoCode}`)
    assert.equal(failure.path, '/from-err')
    assert.equal(failure.cause, err)
  }

  const eloop = Object.assign(new Error('ELOOP: symlink cycle'), { code: 'ELOOP', path: '/loop' })
  assert.equal(toDirScanFailure(eloop, '/fallback').code, 'unknown')
  assert.equal(classifyFileIoError(eloop, '/fallback', { includeEloop: true }).code, 'invalid')

  const domAbort = new DOMException('upstream read abandoned', 'AbortError')
  assert.equal(toDirScanFailure(domAbort, '/fallback').code, 'unknown')
  assert.equal(classifyFileIoError(domAbort, '/fallback').code, 'unknown')
  const abortFailure = classifyFileIoError(domAbort, '/fallback', { includeAbortName: true })
  assert.equal(abortFailure.code, 'aborted')
  assert.equal(abortFailure.path, '/fallback')
  assert.equal(abortFailure.cause, domAbort)

  // Directory scanning strictly follows SDK errno mapping: name-only DOMException('AbortError') without ABORT_ERR stays 'unknown'.
  const root = useTempDir(t, 'helmx-dir-scan-abort-name-')
  const scanned = await scanDirectory(root, undefined, {
    opendir: (target) => opendir(target),
    readdir: async () => {
      throw domAbort
    },
    lstat: (target) => lstat(target),
  })
  assert.ok(!scanned.ok)
  assert.equal(scanned.error.code, 'unknown')

  const strFailure = classifyFileIoError('plain string', '/fallback')
  assert.equal(strFailure.code, 'unknown')
  assert.equal(strFailure.message, 'plain string')
  assert.equal(strFailure.path, '/fallback')
})
