import assert from 'node:assert/strict'
import { lstat, mkdir, opendir, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import {
  classifyFileIoError, openDirScanner, scanDirectory, toDirScanFailure,
  type DirScanHandle, type DirScanIo,
} from '../src/dir-scan.js'
import { errnoError } from './helpers/fs-fixtures.js'

const errno = (code: string | null, target: string) =>
  errnoError(code, code === null ? `no errno for ${target}` : `${code}: stat ${target}`)

const baseIo = (overrides: Partial<DirScanIo> = {}): DirScanIo => ({
  opendir: (target) => opendir(target),
  readdir: (target) => readdir(target, { withFileTypes: true }),
  lstat: (target) => lstat(target),
  ...overrides,
})

const fakeHandle = (read: DirScanHandle['read'], counters: { closed: number }): DirScanHandle => ({
  read,
  close: async () => { counters.closed += 1 },
})

async function makeTree(root: string): Promise<void> {
  await Promise.all([mkdir(path.join(root, 'alpha')), mkdir(path.join(root, 'beta'))])
  await Promise.all([
    writeFile(path.join(root, 'DumpStack.log.tmp'), '', 'utf8'),
    writeFile(path.join(root, 'notes.txt'), 'hello', 'utf8'),
    symlink(path.join(root, 'alpha'), path.join(root, 'link')),
    symlink(path.join(root, 'missing'), path.join(root, 'broken')),
  ])
}

test('entries whose lstat fails (EINVAL / EACCES / EPERM / no errno / ENOENT) are skipped and the rest are still listed', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)
  await mkdir(path.join(root, 'locked-dir'))

  const failures: Record<string, string | null> = {
    'DumpStack.log.tmp': 'EINVAL', 'notes.txt': 'EACCES', broken: null, 'locked-dir': 'EPERM', link: 'ENOENT',
  }
  const lstatCalls: string[] = []
  const scanned = await scanDirectory(root, undefined, baseIo({
    lstat: async (target) => {
      lstatCalls.push(target)
      const fail = failures[path.basename(target)]
      if (fail === undefined) return lstat(target)
      throw errno(fail, target)
    },
  }))
  assert.ok(scanned.ok)
  assert.deepEqual(scanned.value.map((e) => [e.name, e.kind, e.path]).sort(), [
    ['alpha', 'directory', path.join(root, 'alpha')],
    ['beta', 'directory', path.join(root, 'beta')],
  ])
  assert.equal(lstatCalls.length, 7)

  const plain = await scanDirectory(root)
  assert.ok(plain.ok)
  assert.deepEqual(plain.value.map((e) => [e.name, e.kind]).sort(), [
    ['DumpStack.log.tmp', 'file'], ['alpha', 'directory'], ['beta', 'directory'],
    ['broken', 'symlink'], ['link', 'symlink'], ['locked-dir', 'directory'], ['notes.txt', 'file'],
  ])
})

test('paging continues where the previous page stopped, done marks end, close is idempotent, and invalid page sizes fail', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)

  const opened = await openDirScanner(root)
  assert.ok(opened.ok)
  const scanner = opened.value
  for (const badSize of [0, -1, 1.5, Number.NaN]) {
    const invalid = await scanner.next(badSize)
    assert.ok(!invalid.ok && invalid.error.code === 'invalid' && invalid.error.path === root)
  }

  const names: string[] = []
  let done = false
  while (!done) {
    const page = await scanner.next(2)
    assert.ok(page.ok && page.value.entries.length <= 2)
    names.push(...page.value.entries.map((e) => e.name))
    done = page.value.done
  }
  assert.deepEqual([names.length, new Set(names).size], [6, 6])

  await scanner.close()
  await scanner.close()
  const closed = await scanner.next(1)
  assert.ok(!closed.ok && closed.error.code === 'invalid' && closed.error.path === root)
})

test('only the directory handle itself can fail: opendir/readdir errors map onto FileError codes, a failing read is terminal', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  const file = path.join(root, 'file.txt')
  await writeFile(file, 'x', 'utf8')

  const missingPath = path.join(root, 'missing')
  const missing = await openDirScanner(missingPath)
  assert.ok(!missing.ok && missing.error.code === 'not_found' && missing.error.path === missingPath)

  const notDir = await scanDirectory(file)
  assert.ok(!notDir.ok && notDir.error.code === 'not_directory' && notDir.error.path === file)

  const denied = await openDirScanner(root, undefined, baseIo({ opendir: async (target) => { throw errno('EACCES', target) } }))
  assert.ok(!denied.ok && denied.error.code === 'permission_denied' && denied.error.message === `EACCES: stat ${root}` && denied.error.cause instanceof Error)

  const noErrno = await openDirScanner(root, undefined, baseIo({ opendir: async () => { throw new Error('boom') } }))
  assert.ok(!noErrno.ok && noErrno.error.code === 'unknown' && noErrno.error.message === 'boom')

  const counters = { closed: 0 }
  let reads = 0
  const broken = await openDirScanner(root, undefined, baseIo({
    opendir: async () => fakeHandle(async () => (++reads === 1 ? { name: 'entry' } : Promise.reject(errno('EIO', root))), counters),
  }))
  assert.ok(broken.ok)
  const failed = await broken.value.next(16)
  assert.ok(!failed.ok && failed.error.code === 'unknown' && failed.error.path === root)
  assert.equal(reads, 2)
  await broken.value.close()
  assert.equal(counters.closed, 1)

  const sorted = await scanDirectory(root, undefined, baseIo())
  assert.ok(sorted.ok)
  const sdkOrder = await readdir(root, { withFileTypes: true })
  assert.deepEqual(sorted.value.map((e) => e.name), sdkOrder.map((d) => d.name))

  const scanFailed = await scanDirectory(root, undefined, baseIo({ readdir: async () => { throw errno('EIO', root) } }))
  assert.ok(!scanFailed.ok && scanFailed.error.code === 'unknown' && scanFailed.error.path === root)
  assert.equal(counters.closed, 1)
})

test('aborts: before open nothing is touched, while opening the handle is closed, before and during a page they stop the scan', async (t) => {
  const root = useTempDir(t, 'helmx-dir-scan-')
  await makeTree(root)

  const preAborted = new AbortController()
  preAborted.abort()
  let opens = 0
  const countingIo = baseIo({ opendir: async (target) => { opens += 1; return opendir(target) } })
  const before = await openDirScanner(root, preAborted.signal, countingIo)
  assert.ok(!before.ok && before.error.code === 'aborted' && before.error.path === root && opens === 0)

  const opening = new AbortController()
  const counters = { closed: 0 }
  const openedThenAborted = await openDirScanner(root, opening.signal, baseIo({ opendir: async () => { opening.abort(); return fakeHandle(async () => null, counters) } }))
  assert.ok(!openedThenAborted.ok && openedThenAborted.error.code === 'aborted' && counters.closed === 1)

  const opened = await openDirScanner(root, undefined, countingIo)
  assert.ok(opened.ok)
  const late = new AbortController()
  late.abort()
  const latePage = await opened.value.next(16, late.signal)
  assert.ok(!latePage.ok && latePage.error.code === 'aborted')
  await opened.value.close()

  for (const [ioFactory, checkPath] of [
    [(ac: AbortController) => baseIo({ opendir: async () => fakeHandle(async () => { ac.abort(); return { name: 'alpha' } }, counters), lstat: async (tgt) => { throw new Error(`lstat must not run after abort: ${tgt}`) } }), true],
    [(ac: AbortController) => baseIo({ opendir: async () => fakeHandle(async () => ({ name: 'alpha' }), counters), lstat: async (tgt) => { ac.abort(); throw errno('EIO', tgt) } }), false],
  ] as Array<[(ac: AbortController) => DirScanIo, boolean]>) {
    const ac = new AbortController()
    const scan = await openDirScanner(root, undefined, ioFactory(ac))
    assert.ok(scan.ok)
    const res = await scan.value.next(16, ac.signal)
    assert.ok(!res.ok && res.error.code === 'aborted' && (!checkPath || res.error.path === root))
    await scan.value.close()
  }
})

test('classifyFileIoError: maps errno table, optional AbortError name and ELOOP, path preference, and ignores prototype keys', async (t) => {
  for (const [errnoCode, expected] of [
    ['ABORT_ERR', 'aborted'], ['ENOENT', 'not_found'], ['EACCES', 'permission_denied'],
    ['EPERM', 'permission_denied'], ['ENOTDIR', 'not_directory'], ['EISDIR', 'is_directory'],
    ['EINVAL', 'invalid'], ['EIO', 'unknown'], ['toString', 'unknown'],
  ] as const) {
    const err = Object.assign(new Error(`${errnoCode}: boom`), { code: errnoCode, path: '/from-err' })
    const f = classifyFileIoError(err, '/fallback')
    assert.deepEqual([f.code, f.path, f.cause], [expected, '/from-err', err], `errno=${errnoCode}`)
  }

  const eloop = Object.assign(new Error('ELOOP: symlink cycle'), { code: 'ELOOP', path: '/loop' })
  assert.equal(toDirScanFailure(eloop, '/fallback').code, 'unknown')
  assert.equal(classifyFileIoError(eloop, '/fallback', { includeEloop: true }).code, 'invalid')

  const domAbort = new DOMException('upstream read abandoned', 'AbortError')
  assert.equal(toDirScanFailure(domAbort, '/fallback').code, 'unknown')
  assert.equal(classifyFileIoError(domAbort, '/fallback').code, 'unknown')
  const abortFailure = classifyFileIoError(domAbort, '/fallback', { includeAbortName: true })
  assert.deepEqual([abortFailure.code, abortFailure.path, abortFailure.cause], ['aborted', '/fallback', domAbort])

  const root = useTempDir(t, 'helmx-dir-scan-abort-name-')
  const scanned = await scanDirectory(root, undefined, baseIo({ readdir: async () => { throw domAbort } }))
  assert.ok(!scanned.ok && scanned.error.code === 'unknown')

  const strFailure = classifyFileIoError('plain string', '/fallback')
  assert.deepEqual([strFailure.code, strFailure.message, strFailure.path], ['unknown', 'plain string', '/fallback'])
})
