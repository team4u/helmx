/**
 * Unit & RPC integration tests for `@helmx/envfabric` cross-node FS foundation:
 * - `scanTree`: local, real remote `@helmx/node` 1-RPC `envScanTree`, explicit `501 node_capability_unsupported`
 *   when a remote daemon lacks `envScanTree` (never falling back to `envListDir`), and 0ms offline fail-fast (`409 node_offline`);
 * - `withTargetLock`: local symlink alias locking + remote Windows/POSIX normalization without local `fs.realpath`;
 * - `ScopedNodeFs`: local real FS + mocked remote POSIX & Windows (`D:\Docs`) targets covering
 *   0ms `409 node_offline`, symlink `403 path_escape`, CAS `409 conflict`, `createExclusive` `409 already_exists`,
 *   `openBinaryStream` chunked streaming + magic-byte MIME sniffing + `noFollow: true`, `removeFile`, `listDir`, `scanTree`;
 * - `readOnlyGitHistory`: `detectRepo`, `initRepo`, `commitPaths` (own-repo only, nested repo rejected,
 *   no-op returns `committed: false`), `listFileHistory`, `readFileRevision` (strict SHA validation, `maxBytes`,
 *   symlink escape blocking), and 0ms offline fail-fast.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { test } from 'vitest'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import type { BinaryReader, ExecutionEnv, FileInfo, Result } from '@earendil-works/pi-durable/env'
import { FileError, ok, err } from '@earendil-works/pi-durable/env'
import {
  HelmxError,
  type NodeEnvRpcFunctions,
  type NodeRegisterInput,
  type NodeRegisterResult,
} from '@helmx/protocol'
import { createNodeDaemon, type NodeDaemon, type NodeIdentity } from '@helmx/node'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  attachNodeWsGateway,
  createEnvFabric,
  createScopedNodeFs,
  createTargetLock,
  scanNodeTree,
  type HubConnectionLocal,
} from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'

async function startTestHub(expectedNodeId: string, expectedSecret: string) {
  const fabric = createEnvFabric({
    authenticate: (nodeId, token) => nodeId === expectedNodeId && token === `${expectedNodeId}:${expectedSecret}`,
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 60_000,
  })
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr !== null && typeof addr === 'object')
  const gateway = attachNodeWsGateway(server, { registry: testRegistryOf(fabric) })
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    fabric,
    close: async () => {
      await gateway.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await fabric.dispose()
    },
  }
}

async function readStreamAll(stream: ReadableStream<Uint8Array>): Promise<{ chunks: Uint8Array[]; bytes: Uint8Array }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    bytes.set(c, offset)
    offset += c.byteLength
  }
  return { chunks, bytes }
}

test('scanTree: 0ms offline fail-fast, real remote envScanTree RPC, and 501 node_capability_unsupported when daemon lacks envScanTree', async (t) => {
  const root = useTempDir(t, 'helmx-scan-tree-rpc-')
  await mkdir(path.join(root, 'sub', 'deep'), { recursive: true })
  await mkdir(path.join(root, 'node_modules'), { recursive: true })
  await writeFile(path.join(root, 'a.md'), 'alpha', 'utf8')
  await writeFile(path.join(root, 'sub', 'deep', 'b.md'), 'beta', 'utf8')
  await writeFile(path.join(root, 'sub', 'c.txt'), 'gamma', 'utf8')
  await writeFile(path.join(root, 'node_modules', 'ignore.md'), 'ignored', 'utf8')
  await symlink(path.join(root, 'a.md'), path.join(root, 'sym.md'))

  const hub = await startTestHub('node-scan', 'secret-scan')
  t.onTestFinished(async () => {
    await hub.close()
  })

  // 1. Offline node fails fast in 0ms (never waits 30s).
  const t0 = Date.now()
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-scan', root),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )
  assert.ok(Date.now() - t0 < 2000, 'offline scanTree must fail fast without waiting for reconnect')

  // 2. Real remote @helmx/node daemon serves single-RPC envScanTree.
  const identity: NodeIdentity = {
    nodeId: 'node-scan',
    token: 'node-scan:secret-scan',
  }
  const daemon: NodeDaemon = await createNodeDaemon({
    hubUrl: hub.baseUrl,
    identity,
    dataDir: useTempDir(t, 'helmx-node-daemon-data-'),
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200,
    log: () => undefined,
  })
  t.onTestFinished(async () => {
    await daemon.close()
  })

  assert.ok(await daemon.waitUntilRegistered(), 'daemon should register successfully')

  const remoteTree = await hub.fabric.execution.scanTree('node-scan', root, {
    ignoreDirs: ['node_modules'],
    extensions: ['.md'],
  })
  assert.equal(remoteTree.truncated, false)
  assert.deepEqual(
    remoteTree.entries.map((e) => e.relPath),
    ['a.md', 'sub/deep/b.md'],
  )

  await daemon.close()

  // 3. Connected daemon lacking `envScanTree` over real WS fails explicitly with 501 and never calls `envListDir`.
  const legacyHub = await startTestHub('node-legacy', 'secret-legacy')
  t.onTestFinished(async () => {
    await legacyHub.close()
  })

  const listDirCalls: string[] = []
  const ws = new WebSocket(`${legacyHub.wsUrl}?nodeId=node-legacy`)
  t.onTestFinished(async () => {
    ws.terminate()
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  const legacyRpc = createBirpc<
    HubConnectionLocal & { register(input: NodeRegisterInput): Promise<NodeRegisterResult> },
    Record<string, (...args: unknown[]) => unknown>
  >(
    {
      // Deliberately omit `envScanTree` to verify missing-method RPC fails explicitly without `envListDir` fallback.
      envListDir: async (input: unknown) => {
        listDirCalls.push((input as { path: string }).path)
        return { ok: true, value: [] }
      },
    },
    {
      post: (data) => ws.send(JSON.stringify(data)),
      on: (fn) => {
        ws.on('message', (raw) => fn(JSON.parse(String(raw))))
      },
    },
  )

  const regInput: NodeRegisterInput = {
    nodeId: 'node-legacy',
    token: 'node-legacy:secret-legacy',
    hostname: 'legacy-box',
    platform: 'linux',
    version: '0.1.0',
  }
  const regResult: NodeRegisterResult = await legacyRpc.register(regInput)
  assert.equal(regResult.ok, true)

  await assert.rejects(
    () =>
      legacyHub.fabric.execution.scanTree('node-legacy', '/vault', {
        ignoreDirs: ['node_modules'],
        extensions: ['.md'],
      }),
    (e: unknown) => {
      assert.ok(e instanceof HelmxError, `expected HelmxError, got ${String(e)}`)
      assert.equal(e.code, 'node_capability_unsupported')
      assert.equal(e.status, 501)
      const details = e.details as { nodeId?: string; capability?: string } | undefined
      assert.equal(details?.nodeId, 'node-legacy')
      assert.equal(details?.capability, 'envScanTree')
      return true
    },
  )
  assert.deepEqual(listDirCalls, [], 'missing envScanTree must never fall back to envListDir')
})

test('withTargetLock: serializes remote Windows path aliases without touching local fs.realpath', async () => {
  const withTargetLock = createTargetLock({
    nodePlatformOf: (nodeId) => (nodeId === 'win-node' ? 'win32' : process.platform),
  })
  const order: string[] = []
  const gate = deferred<void>()

  const p1 = withTargetLock({ nodeId: 'win-node', path: 'D:\\Docs\\Note.md' }, async () => {
    order.push('first-enter')
    await gate.promise
    order.push('first-exit')
  })

  // Same logical file via lowercase slash syntax and WSL /mnt/d view must share the exact same lock!
  const p2 = withTargetLock({ nodeId: 'win-node', path: 'd:/docs/note.md' }, async () => {
    order.push('second-run')
  })
  const p3 = withTargetLock({ nodeId: 'win-node', path: '/mnt/d/Docs/note.md' }, async () => {
    order.push('third-run')
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(order, ['first-enter'])
  gate.resolve()
  await Promise.all([p1, p2, p3])
  assert.deepEqual(order, ['first-enter', 'first-exit', 'second-run', 'third-run'])
})

test('ScopedNodeFs (local): CRUD, CAS conflict, exclusive create, chunked binary stream + MIME, symlink escape', async (t) => {
  const base = useTempDir(t, 'helmx-scoped-fs-local-')
  const vaultRoot = path.join(base, 'vault')
  const outsideDir = path.join(base, 'outside')
  await mkdir(vaultRoot, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf8')

  const fabric = createEnvFabric({})
  t.onTestFinished(async () => {
    await fabric.dispose()
  })

  const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: vaultRoot })
  const canonRoot = await fs.canonicalRoot()
  assert.ok(path.isAbsolute(canonRoot))

  // createExclusive + mkdirParents + duplicate 409 already_exists
  const created = await fs.createExclusive('notes/hello.md', 'version 1', { mkdirParents: true })
  assert.equal(created.size, Buffer.byteLength('version 1', 'utf8'))
  assert.ok(created.sha256.length === 64)

  await assert.rejects(
    () => fs.createExclusive('notes/hello.md', 'duplicate'),
    (e: unknown) => e instanceof HelmxError && e.code === 'already_exists' && e.status === 409,
  )

  // readText + maxBytes 413
  const read1 = await fs.readText('notes/hello.md')
  assert.equal(read1.content, 'version 1')
  assert.equal(read1.sha256, created.sha256)

  await assert.rejects(
    () => fs.readText('notes/hello.md', { maxBytes: 4 }),
    (e: unknown) => e instanceof HelmxError && e.status === 413,
  )

  // writeTextCas: stale sha256 -> 409 conflict; matching sha256 -> succeeds
  await assert.rejects(
    () => fs.writeTextCas('notes/hello.md', 'version 2', { expectedSha256: '0'.repeat(64) }),
    (e: unknown) => e instanceof HelmxError && e.code === 'conflict' && e.status === 409,
  )
  const updated = await fs.writeTextCas('notes/hello.md', 'version 2', { expectedSha256: read1.sha256 })
  assert.notEqual(updated.sha256, read1.sha256)
  assert.equal((await fs.readText('notes/hello.md')).content, 'version 2')

  // renameFile: move to new folder, duplicate 409 already_exists, then rename back
  await fs.createExclusive('notes/occupied.md', 'taken')
  await assert.rejects(
    () => fs.renameFile('notes/hello.md', 'notes/occupied.md'),
    (e: unknown) => e instanceof HelmxError && e.code === 'already_exists' && e.status === 409,
  )
  const renamed = await fs.renameFile('notes/hello.md', 'archive/renamed.md', { mkdirParents: true })
  assert.equal(renamed.size, Buffer.byteLength('version 2', 'utf8'))
  assert.equal((await fs.readText('archive/renamed.md')).content, 'version 2')
  await fs.renameFile('archive/renamed.md', 'notes/hello.md')
  await fs.removeFile('notes/occupied.md')

  // createDir / renameDir / removeDir + scanTree({ includeDirs: true })
  await fs.createDir('folders/empty-a', { recursive: true })
  await fs.createDir('folders/empty-a', { recursive: true }) // idempotent when recursive
  await assert.rejects(
    () => fs.createDir('folders/empty-a', { recursive: false }),
    (e: unknown) => e instanceof HelmxError && e.code === 'already_exists' && e.status === 409,
  )
  await fs.createDir('folders/empty-b')
  const withDirs = await fs.scanTree({ includeDirs: true, extensions: ['.md'] })
  assert.ok(withDirs.dirs?.includes('folders'))
  assert.ok(withDirs.dirs?.includes('folders/empty-a'))
  assert.ok(withDirs.dirs?.includes('folders/empty-b'))

  // Descendant cycle rejected (400), collision rejected (409), non-empty removeDir rejected (409)
  await assert.rejects(
    () => fs.renameDir('folders', 'folders/empty-a/nested'),
    (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
  )
  await assert.rejects(
    () => fs.renameDir('folders/empty-a', 'folders/empty-b'),
    (e: unknown) => e instanceof HelmxError && e.code === 'already_exists' && e.status === 409,
  )
  await fs.createExclusive('folders/empty-a/inside.md', 'inside')
  await fs.renameDir('folders/empty-a', 'folders/moved-a')
  assert.equal((await fs.readText('folders/moved-a/inside.md')).content, 'inside')
  await assert.rejects(
    () => fs.removeDir('folders/moved-a', { recursive: false }),
    (e: unknown) => e instanceof HelmxError && e.code === 'directory_not_empty' && e.status === 409,
  )
  await fs.removeDir('folders/empty-b', { recursive: false })
  await fs.removeDir('folders', { recursive: true })
  await fs.removeDir('archive', { recursive: false })

  // writeBinary + openBinaryStream chunked streaming (multiple 4 KiB chunks over a 20 KiB PNG-headed payload)
  const pngPayload = new Uint8Array(20 * 1024)
  pngPayload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let i = 8; i < pngPayload.byteLength; i += 1) {
    pngPayload[i] = i & 0xff
  }
  const binWritten = await fs.writeBinary('assets/chart.png', pngPayload, { mkdirParents: true })
  assert.equal(binWritten.size, pngPayload.byteLength)

  const streamRes = await fs.openBinaryStream('assets/chart.png', { chunkBytes: 4096 })
  assert.equal(streamRes.size, pngPayload.byteLength)
  assert.equal(streamRes.mimeType, 'image/png')
  assert.equal(streamRes.inlineSafe, true)
  assert.ok(streamRes.headBytes.byteLength === 4096)
  const collected = await readStreamAll(streamRes.stream)
  assert.ok(collected.chunks.length >= 5, `expected chunked streaming (>= 5 chunks), got ${collected.chunks.length}`)
  assert.deepEqual(collected.bytes, pngPayload)
  await streamRes.close() // idempotent

  // Disguised SVG behind `.png` extension -> inlineSafe: false
  await fs.writeBinary('assets/fake.png', new TextEncoder().encode('<svg><script>alert(1)</script></svg>'))
  const svgStream = await fs.openBinaryStream('assets/fake.png')
  assert.equal(svgStream.mimeType, 'image/svg+xml')
  assert.equal(svgStream.inlineSafe, false)
  await svgStream.close()

  // Symlink escape containment: file symlink pointing outside, parent dir symlink pointing outside, dangling symlink
  await symlink(path.join(outsideDir, 'secret.txt'), path.join(vaultRoot, 'escape-file.txt'))
  await symlink(outsideDir, path.join(vaultRoot, 'escape-dir'))
  await symlink(path.join(vaultRoot, 'nonexistent'), path.join(vaultRoot, 'dangling.txt'))
  await symlink(path.join(vaultRoot, 'notes', 'hello.md'), path.join(vaultRoot, 'inner-link.md'))

  for (const op of [
    () => fs.readText('escape-file.txt'),
    () => fs.readText('escape-dir/secret.txt'),
    () => fs.stat('escape-file.txt'),
    () => fs.writeTextCas('escape-file.txt', 'overwrite'),
    () => fs.writeTextCas('escape-dir/new.txt', 'overwrite'),
    () => fs.writeTextCas('dangling.txt', 'overwrite'),
    () => fs.openBinaryStream('escape-file.txt'),
    () => fs.openBinaryStream('inner-link.md'), // noFollow rejects symlink leaf
    () => fs.removeFile('escape-file.txt'),
    () => fs.removeFile('inner-link.md'), // rejectSymlink defaults to true
    () => fs.createDir('escape-dir/nested'),
    () => fs.renameDir('escape-dir', 'escaped-renamed'),
    () => fs.removeDir('escape-dir'),
  ]) {
    await assert.rejects(
      op,
      (e: unknown) => e instanceof HelmxError && e.code === 'path_escape' && e.status === 403,
    )
  }

  // Invalid relative paths -> 400 validation_error
  for (const bad of ['../secret.txt', '/etc/passwd', 'a\\b.md', 'C:foo.md', 'a//b.md', 'a\u0000b']) {
    await assert.rejects(
      () => fs.readText(bad),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
  }

  // listDir + scanTree + removeFile
  const rootEntries = await fs.listDir('')
  assert.ok(rootEntries.some((e) => e.relPath === 'notes' && e.kind === 'directory'))
  const tree = await fs.scanTree({ extensions: ['.md'] })
  assert.deepEqual(
    tree.entries.map((e) => e.relPath),
    ['notes/hello.md'],
  )

  await fs.removeFile('notes/hello.md')
  await assert.rejects(
    () => fs.stat('notes/hello.md'),
    (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404,
  )
})

test('ScopedNodeFs (mocked remote Windows D:\\Docs + offline fail-fast)', async () => {
  let online = false
  const files = new Map<string, { kind: 'file' | 'directory' | 'symlink'; content?: Uint8Array; canonical?: string }>()
  files.set('d:\\docs', { kind: 'directory', canonical: 'D:\\Docs' })
  files.set('d:\\docs\\sub', { kind: 'directory', canonical: 'D:\\Docs\\sub' })
  files.set('d:\\docs\\sub\\note.md', {
    kind: 'file',
    content: new TextEncoder().encode('hello windows'),
    canonical: 'D:\\Docs\\sub\\note.md',
  })
  files.set('d:\\docs\\escape.txt', {
    kind: 'symlink',
    canonical: 'C:\\Windows\\win.ini',
  })

  const lookup = (p: string) => files.get(p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())

  const mockEnv: Partial<ExecutionEnv> = {
    canonicalPath: async (p) => {
      const entry = lookup(p)
      if (!entry) return err(new FileError('not_found', 'not found', p))
      return ok(entry.canonical ?? p)
    },
    fileInfo: async (p): Promise<Result<FileInfo, FileError>> => {
      const entry = lookup(p)
      if (!entry) return err(new FileError('not_found', 'not found', p))
      return ok({
        name: p.split('\\').pop() ?? p,
        path: p,
        kind: entry.kind,
        size: entry.content?.byteLength ?? 0,
        mtimeMs: 12345,
      })
    },
    readTextFile: async (p) => {
      const entry = lookup(p)
      if (!entry || entry.kind !== 'file' || !entry.content) return err(new FileError('not_found', 'not found', p))
      return ok(new TextDecoder().decode(entry.content))
    },
    writeFile: async (p, content) => {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
      files.set(p.replace(/\//g, '\\').toLowerCase(), { kind: 'file', content: bytes, canonical: p })
      return ok(undefined)
    },
    openBinaryReader: async (p, opts): Promise<Result<BinaryReader, FileError>> => {
      const entry = lookup(p)
      if (!entry) return err(new FileError('not_found', 'not found', p))
      if (opts?.noFollow && entry.kind === 'symlink') return err(new FileError('invalid', 'ELOOP', p))
      const data = entry.content ?? new Uint8Array(0)
      return ok({
        info: async () => ok({ name: p.split('\\').pop() ?? p, path: p, kind: entry.kind, size: data.byteLength, mtimeMs: 12345 }),
        read: async (offset, length) => ok(data.slice(offset, offset + length)),
        scanLines: async () => err(new FileError('not_supported', 'not supported', p)),
        close: async () => {},
      })
    },
  }

  const withTargetLock = createTargetLock({ nodePlatformOf: () => 'win32' })
  const fs = createScopedNodeFs(
    {
      isOnline: () => online,
      nodePlatformOf: () => 'win32',
      envFor: () => mockEnv as ExecutionEnv,
      scanTree: async () => ({ entries: [{ relPath: 'sub/note.md', size: 13, mtimeMs: 12345 }], truncated: false }),
      withTargetLock,
    },
    { nodeId: 'win-box', rootPath: 'D:\\Docs' },
  )

  // Offline node -> 0ms 409 node_offline on every method.
  for (const op of [
    () => fs.canonicalRoot(),
    () => fs.stat('sub/note.md'),
    () => fs.readText('sub/note.md'),
    () => fs.writeTextCas('sub/note.md', 'x'),
    () => fs.updateTextCas('sub/note.md', ({ content }) => content),
    () => fs.editText('sub/note.md', [{ oldText: 'hello', newText: 'hi' }]),
    () => fs.createExclusive('sub/new.md', 'x'),
    () => fs.writeBinary('sub/a.bin', new Uint8Array([1])),
    () => fs.openBinaryStream('sub/note.md'),
    () => fs.removeFile('sub/note.md'),
    () => fs.listDir(''),
    () => fs.scanTree(),
  ]) {
    await assert.rejects(
      op,
      (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
    )
  }

  // Bring online -> Windows paths & case-insensitive containment work seamlessly from Linux Hub!
  online = true
  assert.equal(await fs.canonicalRoot(), 'D:\\Docs')
  const read = await fs.readText('sub/note.md')
  assert.equal(read.content, 'hello windows')

  // Windows symlink escape to C:\Windows\win.ini -> 403 path_escape
  await assert.rejects(
    () => fs.readText('escape.txt'),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_escape' && e.status === 403,
  )

  // Write binary and stream back on Windows target
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nwindows-pdf')
  await fs.writeBinary('sub/doc.pdf', pdfBytes)
  const pdfStream = await fs.openBinaryStream('sub/doc.pdf')
  assert.equal(pdfStream.mimeType, 'application/pdf')
  assert.equal(pdfStream.inlineSafe, true)
  const { bytes } = await readStreamAll(pdfStream.stream)
  assert.deepEqual(bytes, pdfBytes)
  await pdfStream.close()
})

test('readOnlyGitHistory: detectRepo, initRepo, commitPaths (own-repo only + no-op), listFileHistory, readFileRevision, offline fail-fast', async (t) => {
  const base = useTempDir(t, 'helmx-readonly-git-')
  const repoDir = path.join(base, 'vault')
  const nestedSubdir = path.join(repoDir, 'nested')
  const outsideDir = path.join(base, 'outside')
  await mkdir(nestedSubdir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  await writeFile(path.join(outsideDir, 'outside.md'), 'outside', 'utf8')

  const fabric = createEnvFabric({})
  t.onTestFinished(async () => {
    await fabric.dispose()
  })

  const git = fabric.execution.readOnlyGitHistory

  // Offline remote fails fast in 0ms
  await assert.rejects(
    () => git.detectRepo('offline-node', '/vault'),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )

  // Before git init: canInitGit === true, commitPaths refuses with 409 git_not_own_repo
  const beforeInit = await git.detectRepo('local', repoDir)
  assert.equal(beforeInit.gitAvailable, true)
  assert.equal(beforeInit.isOwnRepo, false)
  assert.equal(beforeInit.canInitGit, true)

  await writeFile(path.join(repoDir, 'note.md'), 'v1\n', 'utf8')
  await assert.rejects(
    () => git.commitPaths('local', repoDir, ['note.md'], 'should fail'),
    (e: unknown) => e instanceof HelmxError && e.code === 'git_not_own_repo' && e.status === 409,
  )

  // initRepo succeeds once, then refuses duplicate with 409
  const initRes = await git.initRepo('local', repoDir)
  assert.equal(initRes.initialized, true)
  const afterInit = await git.detectRepo('local', repoDir)
  assert.equal(afterInit.gitAvailable, true)
  assert.equal(afterInit.isOwnRepo, true)
  assert.equal(afterInit.canInitGit, false)

  await assert.rejects(
    () => git.initRepo('local', repoDir),
    (e: unknown) => e instanceof HelmxError && e.code === 'git_already_initialized' && e.status === 409,
  )

  // Nested subdir inside outer repo has isOwnRepo: false, canInitGit: false, and commitPaths MUST refuse 409 git_not_own_repo
  const nestedInfo = await git.detectRepo('local', nestedSubdir)
  assert.equal(nestedInfo.isOwnRepo, false)
  assert.equal(nestedInfo.canInitGit, false)
  await writeFile(path.join(nestedSubdir, 'child.md'), 'child', 'utf8')
  await assert.rejects(
    () => git.commitPaths('local', nestedSubdir, ['child.md'], 'must not pollute parent repo'),
    (e: unknown) => e instanceof HelmxError && e.code === 'git_not_own_repo' && e.status === 409,
  )

  // commitPaths on own repo: commits v1, no-op returns { committed: false }, commits v2
  const c1 = await git.commitPaths('local', repoDir, ['note.md'], 'snapshot v1')
  assert.equal(c1.committed, true)
  assert.ok(c1.rev && /^[0-9a-f]{40}$/.test(c1.rev))

  const noop = await git.commitPaths('local', repoDir, ['note.md'], 'no changes')
  assert.deepEqual(noop, { committed: false })

  await writeFile(path.join(repoDir, 'note.md'), 'v2 updated\n', 'utf8')
  const c2 = await git.commitPaths('local', repoDir, ['note.md'], 'snapshot v2')
  assert.equal(c2.committed, true)
  assert.ok(c2.rev && c2.rev !== c1.rev)

  // listFileHistory + readFileRevision
  const history = await git.listFileHistory('local', repoDir, 'note.md')
  assert.equal(history.gitAvailable, true)
  assert.equal(history.entries.length, 2)
  assert.equal(history.entries[0]!.rev, c2.rev)
  assert.equal(history.entries[0]!.subject, 'snapshot v2')
  assert.equal(history.entries[1]!.rev, c1.rev)
  assert.equal(history.entries[1]!.subject, 'snapshot v1')

  const rev1 = await git.readFileRevision('local', repoDir, 'note.md', c1.rev!)
  assert.equal(rev1.content, 'v1\n')
  assert.equal(rev1.rev, c1.rev)
  assert.equal(rev1.path, 'note.md')

  // Rename file + commit -> listFileHistory (--follow) & readFileRevision still read pre-rename rev!
  const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: repoDir })
  await fs.renameFile('note.md', 'renamed-note.md')
  const c3 = await git.commitPaths('local', repoDir, ['note.md', 'renamed-note.md'], 'rename note')
  assert.equal(c3.committed, true)
  const followedHistory = await git.listFileHistory('local', repoDir, 'renamed-note.md')
  assert.ok(followedHistory.entries.length >= 3)
  const preRenameRev = await git.readFileRevision('local', repoDir, 'renamed-note.md', c1.rev!)
  assert.equal(preRenameRev.content, 'v1\n')
  // Rename back so subsequent checks below stay intact.
  await fs.renameFile('renamed-note.md', 'note.md')
  await git.commitPaths('local', repoDir, ['renamed-note.md', 'note.md'], 'restore note')

  // Strict hex SHA validation rejects refs/flags/short strings/uppercase
  for (const badRev of ['HEAD', 'main', 'abc123', 'ABCDEF1', '--help', '1234567..890abcd']) {
    await assert.rejects(
      () => git.readFileRevision('local', repoDir, 'note.md', badRev),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )
  }

  // maxBytes overflow -> 413
  await assert.rejects(
    () => git.readFileRevision('local', repoDir, 'note.md', c2.rev!, { maxBytes: 4 }),
    (e: unknown) => e instanceof HelmxError && e.status === 413,
  )

  // Symlink escape -> 403 path_escape
  await symlink(path.join(outsideDir, 'outside.md'), path.join(repoDir, 'escape.md'))
  await assert.rejects(
    () => git.listFileHistory('local', repoDir, 'escape.md'),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_escape' && e.status === 403,
  )
  await assert.rejects(
    () => git.commitPaths('local', repoDir, ['escape.md'], 'escape'),
    (e: unknown) => e instanceof HelmxError && e.code === 'path_escape' && e.status === 403,
  )
})

test('scanNodeTree: RPC snapshot tolerates extra fields, normalizes backslashes, and rejects malformed snapshots with 502 node_scan_tree_failed', async () => {
  const makeDeps = (rawValue: unknown) => ({
    isOnline: () => true,
    nodePlatformOf: () => 'linux',
    envFor: () => {
      throw new Error('envFor should not be called')
    },
    getNodeEnvRpc: () =>
      ({
        envScanTree: async () => ({ ok: true, value: rawValue }),
      }) as never,
  })

  const okSnap = await scanNodeTree(
    makeDeps({
      entries: [{ relPath: 'sub\\note.md', size: 12, mtimeMs: 1000, extraEntryField: 'future-daemon' }],
      truncated: false,
      extraOuterField: 42,
    }),
    'node-a',
    '/repo',
  )
  assert.deepEqual(okSnap, {
    entries: [{ relPath: 'sub/note.md', size: 12, mtimeMs: 1000 }],
    truncated: false,
  })

  for (const invalid of [
    { entries: [{ relPath: 'bad\u0000path.md', size: 1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: '', size: 1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: -1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: Number.NaN, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: 1, mtimeMs: Number.POSITIVE_INFINITY }], truncated: false },
    { entries: 'not-an-array', truncated: false },
  ]) {
    await assert.rejects(
      () => scanNodeTree(makeDeps(invalid), 'node-a', '/repo'),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
    )
  }
})

test('scanNodeTree: unsupported/missing envScanTree errors map to 501 node_capability_unsupported while transport, envelope, offline, and abort semantics remain distinct', async () => {
  const makeDeps = (rpc: unknown, isOnline: () => boolean = () => true) => ({
    isOnline,
    nodePlatformOf: () => 'linux',
    envFor: () => {
      throw new Error('envFor must not be called for remote scanTree')
    },
    getNodeEnvRpc: () => rpc as NodeEnvRpcFunctions,
  })

  const assertUnsupported = (e: unknown, expectedCause?: string): boolean => {
    assert.ok(e instanceof HelmxError, `expected HelmxError, got ${String(e)}`)
    assert.equal(e.code, 'node_capability_unsupported')
    assert.equal(e.status, 501)
    const details = e.details as { nodeId?: string; capability?: string; cause?: string } | undefined
    assert.equal(details?.nodeId, 'node-a')
    assert.equal(details?.capability, 'envScanTree')
    if (expectedCause !== undefined) assert.equal(details?.cause, expectedCause)
    return true
  }

  // 1. Runtime missing method on non-proxy RPC stub -> 501 node_capability_unsupported
  await assert.rejects(
    () => scanNodeTree(makeDeps({}), 'node-a', '/repo'),
    (e: unknown) => assertUnsupported(e),
  )

  // 2. Explicit birpc missing-method rejection -> 501 node_capability_unsupported (not 502)
  await assert.rejects(
    () =>
      scanNodeTree(
        makeDeps({
          envScanTree: async () => {
            throw new Error('[birpc] function "envScanTree" not found')
          },
        }),
        'node-a',
        '/repo',
      ),
    (e: unknown) => assertUnsupported(e, '[birpc] function "envScanTree" not found'),
  )

  // 3. RPC error envelope with code `not_supported` -> 501 node_capability_unsupported (not 502)
  await assert.rejects(
    () =>
      scanNodeTree(
        makeDeps({
          envScanTree: async () => ({
            ok: false,
            error: { code: 'not_supported', message: 'envScanTree disabled on daemon' },
          }),
        }),
        'node-a',
        '/repo',
      ),
    (e: unknown) => assertUnsupported(e, 'envScanTree disabled on daemon'),
  )

  // 4. Mid-call disconnect (`undefined` reply while transport closed / offline) -> 409 node_offline (not 501)
  let online = true
  await assert.rejects(
    () =>
      scanNodeTree(
        makeDeps(
          {
            $closed: true,
            envScanTree: async () => {
              online = false
              return undefined
            },
          },
          () => online,
        ),
        'node-a',
        '/repo',
      ),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )

  // 5. Generic RPC transport error and malformed envelopes (`null`, non-boolean `ok`) -> 502 node_scan_tree_failed
  await assert.rejects(
    () =>
      scanNodeTree(
        makeDeps({
          envScanTree: async () => {
            throw new Error('socket reset')
          },
        }),
        'node-a',
        '/repo',
      ),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
  )

  for (const badEnvelope of [null, 'garbage', { ok: 'yes' }]) {
    await assert.rejects(
      () =>
        scanNodeTree(
          makeDeps({
            envScanTree: async () => badEnvelope,
          }),
          'node-a',
          '/repo',
        ),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
    )
  }

  // 6. AbortSignal cancels an in-flight remote envScanTree with 499 aborted
  const gate = deferred<unknown>()
  const ac = new AbortController()
  const inflight = scanNodeTree(
    makeDeps({
      envScanTree: () => gate.promise,
    }),
    'node-a',
    '/repo',
    undefined,
    ac.signal,
  )
  ac.abort()
  await assert.rejects(
    () => inflight,
    (e: unknown) => e instanceof HelmxError && e.code === 'aborted' && e.status === 499,
  )
  gate.resolve({ ok: true, value: { entries: [], truncated: false } })
})
