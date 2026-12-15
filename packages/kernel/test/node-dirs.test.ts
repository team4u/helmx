import assert from 'node:assert/strict'
import { lstat, mkdir, opendir, readdir, symlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, parse } from 'node:path'
import { test } from 'vitest'
import type { DirReader, ExecutionEnv, FileInfo, Result } from '@earendil-works/pi-durable/env'
import { FileError, err, ok } from '@earendil-works/pi-durable/env'
import { HelmxError } from '@helmx/protocol'
import { createEnvFabric, createLocalExecutionEnv } from '@helmx/envfabric'
import type { ExecutionTargetPort } from '@helmx/kernel'
import { handleApi, type CoreRoutesTarget } from '@helmx/hub-http'
import { listNodeDirectories } from '../src/runtime/node-manager/dir-browser.js'
import { useTempDir } from './helpers.js'

function makeStubEnvFabric(opts: {
  online?: boolean
  platform?: string
  env?: Partial<ExecutionEnv>
  onEnvFor?: (nodeId: string, cwd: string) => void
}): ExecutionTargetPort {
  return {
    isOnline: (nodeId: string) => (nodeId === 'local' ? true : opts.online === true),
    nodePlatformOf: (nodeId: string) => (nodeId === 'local' ? process.platform : opts.platform),
    envFor: (nodeId: string, cwd: string) => {
      opts.onEnvFor?.(nodeId, cwd)
      return opts.env as ExecutionEnv
    },
  } as unknown as ExecutionTargetPort
}

function oneShotReader(entries: FileInfo[], onClose?: () => void): DirReader {
  let emitted = false
  return {
    next: async () => {
      if (emitted) return ok({ entries: [], done: true })
      emitted = true
      return ok({ entries, done: true })
    },
    close: async () => { onClose?.() },
  }
}

test('listNodeDirectories (local): sorting, symlinks, default home, root parent:null, error codes, and tolerant lstat skipping', async (t) => {
  const root = useTempDir(t, 'helmx-node-dirs-')
  const work = join(root, 'work')
  const targetDir = join(root, 'linked-target')
  const regularFile = join(work, 'readme.txt')
  for (const d of ['dir10', 'dir2', '.hidden-dir', 'Alpha']) await mkdir(join(work, d), { recursive: true })
  await mkdir(targetDir, { recursive: true })
  await writeFile(regularFile, 'hello', 'utf8')
  await symlink(targetDir, join(work, 'sym-dir'))
  await symlink(regularFile, join(work, 'sym-file'))
  await symlink(join(root, 'does-not-exist'), join(work, 'sym-broken'))

  const fabric = createEnvFabric({})
  const deps = { envFabric: fabric.execution, defaultCwd: root, hasNode: () => false }
  const listing = await listNodeDirectories(deps, 'local', { path: work })
  assert.equal(listing.nodeId, 'local')
  assert.equal(listing.path, work)
  assert.equal(listing.parent, root)
  assert.equal(listing.truncated, false)
  assert.ok(listing.home !== undefined && isAbsolute(listing.home))
  assert.deepEqual(
    listing.entries.map((e) => ({ name: e.name, path: e.path, isSymlink: e.isSymlink ?? false })),
    [
      { name: 'Alpha', path: join(work, 'Alpha'), isSymlink: false },
      { name: 'dir2', path: join(work, 'dir2'), isSymlink: false },
      { name: 'dir10', path: join(work, 'dir10'), isSymlink: false },
      { name: 'sym-dir', path: join(work, 'sym-dir'), isSymlink: true },
      { name: '.hidden-dir', path: join(work, '.hidden-dir'), isSymlink: false },
    ],
  )

  const defaultListing = await listNodeDirectories(deps, 'local')
  assert.equal(defaultListing.path, defaultListing.home)

  const rootPath = parse(root).root
  const rootListing = await listNodeDirectories(deps, 'local', { path: rootPath })
  assert.equal(rootListing.path, rootPath)
  assert.equal(rootListing.parent, null)

  await assert.rejects(() => listNodeDirectories(deps, 'local', { path: join(root, 'missing-dir') }), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
  await assert.rejects(() => listNodeDirectories(deps, 'local', { path: regularFile }), (e: unknown) => e instanceof HelmxError && e.code === 'not_directory' && e.status === 400)
  for (const badPath of ['', '   ', 'relative/dir', '/tmp/a\u0000b']) {
    await assert.rejects(() => listNodeDirectories(deps, 'local', { path: badPath }), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400)
  }

  // Tolerant lstat skipping (Windows EINVAL / ACL EACCES) while keeping missing-dir 404 honest
  const tolWork = join(root, 'tol')
  for (const d of ['dir-a', 'dir-b', 'locked-dir']) await mkdir(join(tolWork, d), { recursive: true })
  await writeFile(join(tolWork, 'DumpStack.log.tmp'), '', 'utf8')
  await writeFile(join(tolWork, 'notes.txt'), 'hello', 'utf8')
  const errno = (code: string, target: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: lstat '${target}'`), { code, path: target })
  const tolDeps = {
    envFabric: makeStubEnvFabric({
      env: createLocalExecutionEnv({
        cwd: root,
        dirScanIo: {
          opendir,
          readdir: (target) => readdir(target, { withFileTypes: true }),
          lstat: async (target) => {
            if (basename(target) === 'DumpStack.log.tmp') throw errno('EINVAL', target)
            if (basename(target) === 'locked-dir') throw errno('EACCES', target)
            return lstat(target)
          },
        },
      }),
    }),
    defaultCwd: root,
    hasNode: () => false,
  }
  const tolListing = await listNodeDirectories(tolDeps, 'local', { path: tolWork })
  assert.deepEqual(tolListing.entries.map((e) => ({ name: e.name, path: e.path })), [
    { name: 'dir-a', path: join(tolWork, 'dir-a') },
    { name: 'dir-b', path: join(tolWork, 'dir-b') },
  ])
  await assert.rejects(() => listNodeDirectories(tolDeps, 'local', { path: join(root, 'missing-dir') }), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
})

test('listNodeDirectories (remote & includeFiles): 404/409, win32/UNC roots, truncation, and dirs-first priority', async (t) => {
  let envForCalled = false
  const offlineFabric = makeStubEnvFabric({ online: false, onEnvFor: () => { envForCalled = true } })
  await assert.rejects(() => listNodeDirectories({ envFabric: offlineFabric, defaultCwd: '/hub', hasNode: () => false }, 'gpu-1'), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
  await assert.rejects(() => listNodeDirectories({ envFabric: offlineFabric, defaultCwd: '/hub', hasNode: () => true }, 'gpu-1'), (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409)
  assert.equal(envForCalled, false)

  let readerClosedCount = 0
  const winFabric = makeStubEnvFabric({
    online: true,
    platform: 'win32',
    env: {
      absolutePath: async (p: string): Promise<Result<string, FileError>> => ok(p === '~' ? 'C:\\Users\\alice' : p),
      openDirReader: async (dirPath: string) => ok(oneShotReader(
        dirPath === 'C:\\Users\\alice'
          ? [
              { name: 'Projects', path: 'C:\\Users\\alice\\Projects', kind: 'directory', size: 0, mtimeMs: 0 },
              { name: 'notes.md', path: 'C:\\Users\\alice\\notes.md', kind: 'file', size: 10, mtimeMs: 0 },
            ]
          : [],
        () => { readerClosedCount += 1 },
      )),
      canonicalPath: async (p: string) => err(new FileError('not_found', 'none', p)),
      fileInfo: async (p: string) => err(new FileError('not_found', 'none', p)),
    },
  })
  const winHome = await listNodeDirectories({ envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true }, 'win-box')
  assert.equal(winHome.platform, 'win32')
  assert.equal(winHome.home, 'C:\\Users\\alice')
  assert.equal(winHome.parent, 'C:\\Users')
  assert.deepEqual(winHome.entries, [{ name: 'Projects', path: 'C:\\Users\\alice\\Projects' }])

  const winDriveRoot = await listNodeDirectories({ envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true }, 'win-box', { path: 'c:/' })
  assert.equal(winDriveRoot.path, 'C:\\')
  assert.equal(winDriveRoot.parent, null)

  const winUncRoot = await listNodeDirectories({ envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true }, 'win-box', { path: '\\\\srv\\share' })
  assert.equal(winUncRoot.path, '\\\\srv\\share\\')
  assert.equal(winUncRoot.parent, null)
  assert.equal(readerClosedCount, 3)

  // Truncation cap (> 1000 dirs)
  const manyDirs: FileInfo[] = Array.from({ length: 1200 }, (_, i) => ({ name: `dir-${i}`, path: `/many/dir-${i}`, kind: 'directory', size: 0, mtimeMs: 0 }))
  const posixFabric = makeStubEnvFabric({
    online: true, platform: 'linux',
    env: { absolutePath: async () => ok('/home/bob'), openDirReader: async () => ok(oneShotReader(manyDirs)) },
  })
  const trunc = await listNodeDirectories({ envFabric: posixFabric, defaultCwd: '/hub', hasNode: () => true }, 'linux-box', { path: '/many/' })
  assert.equal(trunc.path, '/many')
  assert.equal(trunc.parent, '/')
  assert.equal(trunc.truncated, true)
  assert.equal(trunc.entries.length, 1000)

  // includeFiles: dirs first, follows symlinks, skips broken symlinks
  const root = useTempDir(t, 'helmx-node-files-')
  const work = join(root, 'work')
  const targetDir = join(root, 'target-dir')
  await mkdir(join(work, 'sub-b'), { recursive: true })
  await mkdir(join(work, 'sub-a'), { recursive: true })
  await mkdir(targetDir, { recursive: true })
  const realFile = join(root, 'external.json')
  await writeFile(realFile, '{}', 'utf8')
  await writeFile(join(work, 'alpha.txt'), 'a', 'utf8')
  await writeFile(join(work, '.env'), 'SECRET=1', 'utf8')
  await symlink(targetDir, join(work, 'link-dir'))
  await symlink(realFile, join(work, 'link-file.json'))
  await symlink(join(root, 'does-not-exist'), join(work, 'broken-link'))

  const localDeps = { envFabric: makeStubEnvFabric({ env: createLocalExecutionEnv({ cwd: root }) }), defaultCwd: root, hasNode: () => false }
  assert.deepEqual((await listNodeDirectories(localDeps, 'local', { path: work })).entries.map((e) => e.name), ['link-dir', 'sub-a', 'sub-b'])
  const withFiles = await listNodeDirectories(localDeps, 'local', { path: work, includeFiles: true })
  assert.deepEqual(
    withFiles.entries.map((e) => ({ name: e.name, kind: e.kind, isSymlink: e.isSymlink ?? false })),
    [
      { name: 'link-dir', kind: 'directory', isSymlink: true },
      { name: 'sub-a', kind: 'directory', isSymlink: false },
      { name: 'sub-b', kind: 'directory', isSymlink: false },
      { name: 'alpha.txt', kind: 'file', isSymlink: false },
      { name: 'link-file.json', kind: 'file', isSymlink: true },
      { name: '.env', kind: 'file', isSymlink: false },
    ],
  )

  // 1,200 files emitted before 3 dirs -> all 3 dirs still preserved at top
  const heavyEntries: FileInfo[] = [
    ...Array.from({ length: 1200 }, (_, i) => {
      const name = `file-${String(i).padStart(4, '0')}.log`
      return { name, path: `/heavy/${name}`, kind: 'file' as const, size: 1, mtimeMs: 0 }
    }),
    ...['dir-c', 'dir-a', 'dir-b'].map((name) => ({ name, path: `/heavy/${name}`, kind: 'directory' as const, size: 0, mtimeMs: 0 })),
  ]
  const heavyFabric = makeStubEnvFabric({
    online: true, platform: 'linux',
    env: {
      absolutePath: async (p: string) => ok(p),
      openDirReader: async (p: string) => (p === '/heavy' ? ok(oneShotReader(heavyEntries)) : err(new FileError('not_found', 'missing', p))),
      canonicalPath: async (p: string) => err(new FileError('not_found', 'none', p)),
      fileInfo: async (p: string) => err(new FileError('not_found', 'none', p)),
    },
  })
  const heavyRes = await listNodeDirectories({ envFabric: heavyFabric, defaultCwd: '/hub', hasNode: () => true }, 'linux-box', { path: '/heavy', includeFiles: true })
  assert.equal(heavyRes.truncated, true)
  assert.equal(heavyRes.entries.length, 1000)
  assert.deepEqual(heavyRes.entries.slice(0, 4).map((e) => ({ name: e.name, kind: e.kind })), [
    { name: 'dir-a', kind: 'directory' }, { name: 'dir-b', kind: 'directory' },
    { name: 'dir-c', kind: 'directory' }, { name: 'file-0000.log', kind: 'file' },
  ])
})

test('HTTP GET /api/nodes/:id/dirs: routes and validates nodeId, path, includeFiles, and method', async () => {
  const calls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const target = {
    nodes: {
      listNodeDirectories: async (nodeId: string, opts?: { path?: string; includeFiles?: boolean }) => {
        calls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}), ...(opts?.includeFiles !== undefined ? { includeFiles: opts.includeFiles } : {}) })
        return { nodeId, platform: 'posix' as const, path: opts?.path ?? '/home/u', parent: '/', home: '/home/u', entries: [{ name: 'repo', path: '/home/u/repo' }], truncated: false }
      },
    },
  } as unknown as CoreRoutesTarget

  async function callApi(method: string, path: string) {
    try {
      const res = await handleApi(new Request(`http://hub${path}`, { method }), target)
      return { status: res.status, json: (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined }
    } catch (error) {
      if (error instanceof HelmxError) return { status: error.status, code: error.code }
      throw error
    }
  }

  const okRes = await callApi('GET', '/api/nodes/local/dirs?path=%2Fsrv%2Fapp')
  assert.equal(okRes.status, 200)
  assert.equal(okRes.json?.['nodeId'], 'local')
  assert.equal(okRes.json?.['path'], '/srv/app')

  const filesRes = await callApi('GET', '/api/nodes/local/dirs?path=%2Fsrv%2Fapp&includeFiles=true')
  assert.equal(filesRes.status, 200)
  assert.deepEqual(calls, [{ nodeId: 'local', path: '/srv/app' }, { nodeId: 'local', path: '/srv/app', includeFiles: true }])
  assert.equal((await callApi('GET', '/api/nodes/-bad/dirs')).status, 400)
  assert.equal((await callApi('POST', '/api/nodes/local/dirs')).status, 404)
})
