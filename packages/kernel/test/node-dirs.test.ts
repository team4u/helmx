/**
 * Tests for node directory browsing (`listNodeDirectories` & `GET /api/nodes/:id/dirs`):
 * - `local` node listing (default home, subdirs, hidden dirs, directory symlinks, file/broken symlink filtering, sorting, root `parent: null`);
 * - Unknown / offline remote nodes fail fast (`404 not_found` / `409 node_offline`) without waiting or falling back to `local`;
 * - Remote POSIX & Windows (`C:\`, UNC `\\srv\share\`) path normalization, parent calculation, and bounded truncation;
 * - HTTP route dispatch & boundary validation (`GET /api/nodes/:id/dirs`).
 */
import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, parse } from 'node:path'
import { test } from 'node:test'
import type { DirReader, ExecutionEnv, FileInfo, Result } from '@earendil-works/pi-durable/env'
import { FileError, err, ok } from '@earendil-works/pi-durable/env'
import { HelmxError } from '@helmx/protocol'
import { createEnvFabric, type EnvFabric } from '../src/env/index.js'
import { handleApi, type CoreRoutesTarget } from '../src/http/routes.js'
import { listNodeDirectories } from '../src/runtime/node-manager/dir-browser.js'

async function makeTempDir(prefix: string): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises')
  return mkdtemp(join(tmpdir(), prefix))
}

function makeStubEnvFabric(opts: {
  online?: boolean
  platform?: string
  env?: Partial<ExecutionEnv>
  onEnvFor?: (nodeId: string, cwd: string) => void
}): EnvFabric {
  return {
    isOnline: (nodeId: string) => (nodeId === 'local' ? true : opts.online === true),
    nodePlatformOf: (nodeId: string) => (nodeId === 'local' ? process.platform : opts.platform),
    envFor: (nodeId: string, cwd: string) => {
      opts.onEnvFor?.(nodeId, cwd)
      return opts.env as ExecutionEnv
    },
  } as unknown as EnvFabric
}

test('listNodeDirectories (local): lists subdirectories, follows dir symlinks, filters files/broken symlinks, sorts naturally', { timeout: 60_000 }, async (t) => {
  const root = await makeTempDir('helmx-node-dirs-')
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  }, { timeout: 60_000 })

  const work = join(root, 'work')
  const targetDir = join(root, 'linked-target')
  const regularFile = join(work, 'readme.txt')
  await mkdir(join(work, 'dir10'), { recursive: true })
  await mkdir(join(work, 'dir2'), { recursive: true })
  await mkdir(join(work, '.hidden-dir'), { recursive: true })
  await mkdir(join(work, 'Alpha'), { recursive: true })
  await mkdir(targetDir, { recursive: true })
  await writeFile(regularFile, 'hello', 'utf8')
  await symlink(targetDir, join(work, 'sym-dir'))
  await symlink(regularFile, join(work, 'sym-file'))
  await symlink(join(root, 'does-not-exist'), join(work, 'sym-broken'))

  const fabric = createEnvFabric({})
  const listing = await listNodeDirectories(
    { envFabric: fabric, defaultCwd: root, hasNode: () => false },
    'local',
    { path: work },
  )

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

  // Default path resolves home directory without throwing
  const defaultListing = await listNodeDirectories(
    { envFabric: fabric, defaultCwd: root, hasNode: () => false },
    'local',
  )
  assert.equal(defaultListing.path, defaultListing.home)

  // Root path (platform root: '/' on POSIX, 'C:\' on Windows) returns parent: null
  const rootPath = parse(root).root
  const rootListing = await listNodeDirectories(
    { envFabric: fabric, defaultCwd: root, hasNode: () => false },
    'local',
    { path: rootPath },
  )
  assert.equal(rootListing.path, rootPath)
  assert.equal(rootListing.parent, null)

  // Missing directory -> 404 not_found
  await assert.rejects(
    () =>
      listNodeDirectories(
        { envFabric: fabric, defaultCwd: root, hasNode: () => false },
        'local',
        { path: join(root, 'missing-dir') },
      ),
    (errVal: unknown) => errVal instanceof HelmxError && errVal.code === 'not_found' && errVal.status === 404,
  )

  // Regular file -> 400 not_directory
  await assert.rejects(
    () =>
      listNodeDirectories(
        { envFabric: fabric, defaultCwd: root, hasNode: () => false },
        'local',
        { path: regularFile },
      ),
    (errVal: unknown) => errVal instanceof HelmxError && errVal.code === 'not_directory' && errVal.status === 400,
  )

  // Validation errors (relative / empty / NUL)
  for (const badPath of ['', '   ', 'relative/dir', '/tmp/a\u0000b']) {
    await assert.rejects(
      () =>
        listNodeDirectories(
          { envFabric: fabric, defaultCwd: root, hasNode: () => false },
          'local',
          { path: badPath },
        ),
      (errVal: unknown) => errVal instanceof HelmxError && errVal.code === 'validation_error' && errVal.status === 400,
    )
  }
})

test('listNodeDirectories (remote): unknown 404, offline 409 without local fallback, win32 roots, and truncation', { timeout: 60_000 }, async () => {
  let envForCalled = false
  const offlineFabric = makeStubEnvFabric({
    online: false,
    onEnvFor: () => {
      envForCalled = true
    },
  })

  await assert.rejects(
    () =>
      listNodeDirectories(
        { envFabric: offlineFabric, defaultCwd: '/hub', hasNode: () => false },
        'gpu-1',
      ),
    (errVal: unknown) => errVal instanceof HelmxError && errVal.code === 'not_found' && errVal.status === 404,
  )
  assert.equal(envForCalled, false)

  await assert.rejects(
    () =>
      listNodeDirectories(
        { envFabric: offlineFabric, defaultCwd: '/hub', hasNode: () => true },
        'gpu-1',
      ),
    (errVal: unknown) => errVal instanceof HelmxError && errVal.code === 'node_offline' && errVal.status === 409,
  )
  assert.equal(envForCalled, false, 'offline remote node must fail immediately without touching envFor')

  // Windows remote node: drive root, subdir, UNC root, and reader close
  let readerClosedCount = 0
  const winEnv: Partial<ExecutionEnv> = {
    absolutePath: async (p: string): Promise<Result<string, FileError>> => {
      if (p === '~') return ok('C:\\Users\\alice')
      return ok(p)
    },
    openDirReader: async (dirPath: string): Promise<Result<DirReader, FileError>> => {
      let emitted = false
      const reader: DirReader = {
        next: async (): Promise<Result<{ entries: FileInfo[]; done: boolean }, FileError>> => {
          if (emitted) return ok({ entries: [], done: true })
          emitted = true
          if (dirPath === 'C:\\Users\\alice') {
            return ok({
              entries: [
                { name: 'Projects', path: 'C:\\Users\\alice\\Projects', kind: 'directory', size: 0, mtimeMs: 0 },
                { name: 'notes.md', path: 'C:\\Users\\alice\\notes.md', kind: 'file', size: 10, mtimeMs: 0 },
              ],
              done: true,
            })
          }
          return ok({ entries: [], done: true })
        },
        close: async () => {
          readerClosedCount += 1
        },
      }
      return ok(reader)
    },
    canonicalPath: async (p: string) => err(new FileError('not_found', 'none', p)),
    fileInfo: async (p: string) => err(new FileError('not_found', 'none', p)),
  }
  const winFabric = makeStubEnvFabric({ online: true, platform: 'win32', env: winEnv })

  const winHome = await listNodeDirectories(
    { envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true },
    'win-box',
  )
  assert.equal(winHome.platform, 'win32')
  assert.equal(winHome.home, 'C:\\Users\\alice')
  assert.equal(winHome.path, 'C:\\Users\\alice')
  assert.equal(winHome.parent, 'C:\\Users')
  assert.deepEqual(winHome.entries, [{ name: 'Projects', path: 'C:\\Users\\alice\\Projects' }])

  const winDriveRoot = await listNodeDirectories(
    { envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true },
    'win-box',
    { path: 'c:/' },
  )
  assert.equal(winDriveRoot.path, 'C:\\')
  assert.equal(winDriveRoot.parent, null)

  const winUncRoot = await listNodeDirectories(
    { envFabric: winFabric, defaultCwd: '/hub', hasNode: () => true },
    'win-box',
    { path: '\\\\srv\\share' },
  )
  assert.equal(winUncRoot.path, '\\\\srv\\share\\')
  assert.equal(winUncRoot.parent, null)
  assert.equal(readerClosedCount, 3)

  // Truncation cap (> 1000 dirs)
  const manyEntries: FileInfo[] = Array.from({ length: 1200 }, (_, i) => ({
    name: `dir-${i}`,
    path: `/many/dir-${i}`,
    kind: 'directory',
    size: 0,
    mtimeMs: 0,
  }))
  const posixTruncEnv: Partial<ExecutionEnv> = {
    absolutePath: async () => ok('/home/bob'),
    openDirReader: async () => {
      let sent = false
      return ok({
        next: async () => {
          if (sent) return ok({ entries: [], done: true })
          sent = true
          return ok({ entries: manyEntries, done: false })
        },
        close: async () => {},
      })
    },
  }
  const posixFabric = makeStubEnvFabric({ online: true, platform: 'linux', env: posixTruncEnv })
  const truncatedRes = await listNodeDirectories(
    { envFabric: posixFabric, defaultCwd: '/hub', hasNode: () => true },
    'linux-box',
    { path: '/many/' },
  )
  assert.equal(truncatedRes.path, '/many')
  assert.equal(truncatedRes.parent, '/')
  assert.equal(truncatedRes.truncated, true)
  assert.equal(truncatedRes.entries.length, 1000)
})

test('HTTP GET /api/nodes/:id/dirs: routes, validates nodeId & path, and returns 501 when unimplemented', { timeout: 60_000 }, async () => {
  const calls: Array<{ nodeId: string; path?: string }> = []
  const makeStubKernel = (withHandler: boolean): CoreRoutesTarget =>
    ({
      auth: { status: async () => ({ configured: true }), verifyToken: async () => true },
      events: { response: () => new Response(null, { status: 200 }) },
      profiles: { list: async () => [], get: async () => undefined, save: async (p: unknown) => p, delete: async () => {}, getSystem: async () => '' },
      skills: { list: async () => [], readFile: async () => '' },
      credentials: { list: async () => [], set: async () => {}, delete: async () => {} },
      providers: { list: async () => [], save: async (x: unknown) => x },
      artifacts: { get: async () => ({}), list: async () => [], writeUploaded: async () => ({}) },
      plugins: { list: async () => [], enable: async () => {}, disable: async () => {}, listActions: async () => [], invokeAction: async () => null, getConfig: () => ({}), getConfigSchema: () => ({}), setConfig: () => {}, listRoutes: () => [], getPublicDoc: async () => ({}), getPublicSessionDoc: () => ({}), getClientModule: async () => '' },
      conversations: { listConversations: () => [], getConversationDetail: async () => ({}), getConversationEntry: async () => ({}), createConversation: async () => ({}), updateConversation: async () => ({}), deleteConversation: async () => {}, submitInput: async () => ({}), withdrawQueuedInput: async () => ({}), waitForInput: async () => ({}), abortConversation: async () => {}, resetConversation: async () => ({}), compactConversation: async () => ({}), forkConversation: async () => ({}), search: async () => [] },
      asks: { listAsks: () => [], answerAsk: async () => ({}), cancelAsk: async () => ({}) },
      models: { listModels: async () => ({ models: [], thinkingLevels: {} }), setDisabledModels: async () => ({ models: [], thinkingLevels: {} }), setDefaultModel: async () => {}, setModelThinkingDefault: async () => {}, listModelProviders: () => [] },
      nodes: {
        listNodes: async () => [],
        issueNodeToken: async () => ({}) as never,
        removeNode: async () => {},
        execEnv: async () => ({ ok: true, exitCode: 0, output: '', timedOut: false }),
        ...(withHandler
          ? {
              listNodeDirectories: async (nodeId: string, opts?: { path?: string }) => {
                calls.push({ nodeId, ...(opts?.path !== undefined ? { path: opts.path } : {}) })
                return {
                  nodeId,
                  platform: 'posix' as const,
                  path: opts?.path ?? '/home/u',
                  parent: '/',
                  home: '/home/u',
                  entries: [{ name: 'repo', path: '/home/u/repo' }],
                  truncated: false,
                }
              },
            }
          : {}),
      },
    }) as unknown as CoreRoutesTarget

  async function callApi(method: string, path: string, target: CoreRoutesTarget): Promise<{ status: number; code?: string; json?: any }> {
    try {
      const res = await handleApi(new Request(`http://hub${path}`, { method }), target)
      const json = (await res.json().catch(() => undefined)) as { error?: { code?: string } } | undefined
      return { status: res.status, code: json?.error?.code, json }
    } catch (error) {
      if (error instanceof HelmxError) return { status: error.status, code: error.code }
      throw error
    }
  }

  const notImpl = await callApi('GET', '/api/nodes/local/dirs', makeStubKernel(false))
  assert.equal(notImpl.status, 501)
  assert.equal(notImpl.code, 'not_implemented')

  const okRes = await callApi('GET', '/api/nodes/local/dirs?path=%2Fsrv%2Fapp', makeStubKernel(true))
  assert.equal(okRes.status, 200)
  const json = okRes.json as { nodeId: string; path: string; entries: Array<{ name: string }> }
  assert.equal(json.nodeId, 'local')
  assert.equal(json.path, '/srv/app')
  assert.deepEqual(calls, [{ nodeId: 'local', path: '/srv/app' }])

  const badNode = await callApi('GET', '/api/nodes/-bad/dirs', makeStubKernel(true))
  assert.equal(badNode.status, 400)

  const wrongMethod = await callApi('POST', '/api/nodes/local/dirs', makeStubKernel(true))
  assert.equal(wrongMethod.status, 404)
})
