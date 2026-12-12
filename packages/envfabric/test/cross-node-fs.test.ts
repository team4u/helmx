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
  NodeRegistry,
  scanNodeTree,
  type HubConnectionLocal,
} from '../src/index.js'
import * as envfabricPublic from '../src/index.js'
import { NodeTransportClosedError } from '../src/ws-gateway.js'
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

  // 3. Connected daemon that omits `capabilities.envScanTree` over real WS fails pre-RPC with 501
  //    without sending a single RPC frame or calling `envListDir`.
  const legacyHub = await startTestHub('node-legacy', 'secret-legacy')
  t.onTestFinished(async () => {
    await legacyHub.close()
  })

  const listDirCalls: string[] = []
  const legacyFramesReceived: unknown[] = []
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
      // Deliberately omit `envScanTree` to verify undeclared capability fails pre-RPC without `envListDir` fallback.
      envListDir: async (input: unknown) => {
        listDirCalls.push((input as { path: string }).path)
        return { ok: true, value: [] }
      },
    },
    {
      post: (data) => ws.send(JSON.stringify(data)),
      on: (fn) => {
        ws.on('message', (raw) => {
          const parsed = JSON.parse(String(raw))
          legacyFramesReceived.push(parsed)
          fn(parsed)
        })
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

  const framesBeforeScan = legacyFramesReceived.length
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
      const details = e.details as { nodeId?: string; capability?: string; cause?: string } | undefined
      assert.equal(details?.nodeId, 'node-legacy')
      assert.equal(details?.capability, 'envScanTree')
      assert.equal(details?.cause, undefined)
      return true
    },
  )
  assert.equal(legacyFramesReceived.length, framesBeforeScan, 'missing capabilities.envScanTree must reject pre-RPC without sending any frame')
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
    supportsEnvScanTree: () => true,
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

/** Helper: connect a raw WS fake daemon to `attachNodeWsGateway` with configurable capabilities and `envScanTree` handler. */
async function connectFakeScanNode(
  wsUrl: string,
  opts: {
    nodeId: string
    secret: string
    capabilities?: NodeRegisterInput['capabilities']
    envScanTree?: (input: unknown) => Promise<unknown>
  },
) {
  const ws = new WebSocket(`${wsUrl}?nodeId=${encodeURIComponent(opts.nodeId)}`)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  const receivedFrames: unknown[] = []
  const local: Record<string, (...args: unknown[]) => unknown> = {}
  if (opts.envScanTree !== undefined) {
    local['envScanTree'] = opts.envScanTree
  }
  const rpc = createBirpc<
    HubConnectionLocal & { register(input: NodeRegisterInput): Promise<NodeRegisterResult> },
    Record<string, (...args: unknown[]) => unknown>
  >(local, {
    post: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data))
    },
    on: (fn) => {
      ws.on('message', (raw) => {
        const parsed = JSON.parse(String(raw))
        receivedFrames.push(parsed)
        fn(parsed)
      })
    },
    serialize: (d) => d,
    deserialize: (d) => d,
  })
  const reg = await rpc.register({
    nodeId: opts.nodeId,
    token: `${opts.nodeId}:${opts.secret}`,
    hostname: 'fake-scan-box',
    platform: 'linux',
    version: '0.2.0',
    ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
  })
  return {
    ws,
    rpc,
    reg,
    receivedFrames,
    close: () => {
      try {
        rpc.$close()
      } catch {
        // already closed
      }
      ws.terminate()
    },
  }
}

test('scanTree over real WS: handshake capability gating, CLOSING/disconnect 409, online send failure 502, valid not_supported 501, bad envelopes 502, 504 deadline, and 499 abort', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  const hub = await startTestHub('node-ws', 'secret-ws')
  t.onTestFinished(async () => {
    await hub.close()
  })

  // 1. Invalid `capabilities.envScanTree` type is rejected at registration (never coerced).
  const badCapPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: 'yes' } as never,
  })
  t.onTestFinished(() => badCapPeer.close())
  assert.equal(badCapPeer.reg.ok, false)
  assert.equal(badCapPeer.reg.reason, 'invalid capabilities')
  badCapPeer.close()

  // 2. Explicit `capabilities.envScanTree: false` rejects pre-RPC with 501 (0 frames sent, even if handler exists).
  let handlerCalled = 0
  const falseCapPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: false },
    envScanTree: async () => {
      handlerCalled += 1
      return { ok: true, value: { entries: [], truncated: false } }
    },
  })
  t.onTestFinished(() => falseCapPeer.close())
  assert.equal(falseCapPeer.reg.ok, true)
  const framesBeforeFalseCap = falseCapPeer.receivedFrames.length
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-ws', '/repo'),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_capability_unsupported' &&
      e.status === 501 &&
      (e.details as { nodeId?: string; capability?: string; cause?: string } | undefined)?.capability === 'envScanTree' &&
      (e.details as { cause?: string } | undefined)?.cause === undefined,
  )
  assert.equal(handlerCalled, 0)
  assert.equal(falseCapPeer.receivedFrames.length, framesBeforeFalseCap)
  falseCapPeer.close()

  // 3. Real WS with `capabilities.envScanTree: true`: verify online send failure (502), remote throw (502),
  //    valid `not_supported` (501), valid RpcResult business errors, bad envelopes (502), 504 deadline, and 499 abort.
  let nextHandler: (input: unknown) => Promise<unknown> = async () => ({
    ok: true,
    value: { entries: [{ relPath: 'ok.md', size: 3, mtimeMs: 1 }], truncated: false },
  })
  const peer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: (input) => nextHandler(input),
  })
  t.onTestFinished(() => peer.close())
  assert.equal(peer.reg.ok, true)

  const registry = testRegistryOf(hub.fabric)

  // 3a. Online send failure while WS stays OPEN -> gateway rejects (never `undefined`), scanTree maps to 502, socket stays healthy.
  const conn = registry.get('node-ws')
  assert.ok(conn !== undefined)
  assert.equal(conn.socket.readyState, WebSocket.OPEN)
  const originalSend = conn.socket.send.bind(conn.socket)
  conn.socket.send = (() => {
    throw new Error('EAGAIN transient write failure')
  }) as typeof conn.socket.send
  try {
    await assert.rejects(
      () => hub.fabric.execution.scanTree('node-ws', '/repo'),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'node_scan_tree_failed' &&
        e.status === 502 &&
        String((e.details as { cause?: string } | undefined)?.cause).includes('EAGAIN transient write failure'),
    )
  } finally {
    conn.socket.send = originalSend
  }
  assert.equal(conn.socket.readyState, WebSocket.OPEN, 'transient online send error must not kill healthy OPEN socket')
  const recovered = await hub.fabric.execution.scanTree('node-ws', '/repo')
  assert.deepEqual(
    recovered.entries.map((entry) => entry.relPath),
    ['ok.md'],
  )

  // 3b. Remote unhandled throw over real WS while online (birpc sends JSON `{}`) -> 502 (never swallowed to undefined or guessed as 501).
  nextHandler = async () => {
    throw new Error('unexpected remote crash')
  }
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-ws', '/repo'),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
  )

  // 3c. Valid `{ ok: false, error: { code: 'not_supported', message } }` -> 501 node_capability_unsupported with cause.
  nextHandler = async () => ({
    ok: false,
    error: { code: 'not_supported', message: 'envScanTree disabled on daemon' },
  })
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-ws', '/repo'),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_capability_unsupported' &&
      e.status === 501 &&
      (e.details as { nodeId?: string; capability?: string; cause?: string } | undefined)?.nodeId === 'node-ws' &&
      (e.details as { capability?: string } | undefined)?.capability === 'envScanTree' &&
      (e.details as { cause?: string } | undefined)?.cause === 'envScanTree disabled on daemon',
  )

  // 3d. Valid business `RpcResult` errors preserve exact protocol status/code mapping.
  for (const [rpcCode, expectedCode, expectedStatus] of [
    ['not_found', 'not_found', 404],
    ['not_directory', 'not_a_directory', 400],
    ['permission_denied', 'permission_denied', 403],
    ['invalid', 'validation_error', 400],
    ['aborted', 'aborted', 499],
  ] as const) {
    nextHandler = async () => ({
      ok: false,
      error: { code: rpcCode, message: `business ${rpcCode}` },
    })
    await assert.rejects(
      () => hub.fabric.execution.scanTree('node-ws', '/repo'),
      (e: unknown) => e instanceof HelmxError && e.code === expectedCode && e.status === expectedStatus,
    )
  }

  // 3e. Malformed envelopes (including `undefined`, `null`, array, non-boolean `ok`, and invalid `ok:false` error objects
  //     such as `{ ok: false, error: { code: 'not_supported' } }` without message) all map strictly to 502, never 501.
  for (const badEnvelope of [
    undefined,
    null,
    'garbage',
    [1, 2],
    { ok: 'yes' },
    { ok: false },
    { ok: false, error: null },
    { ok: false, error: 'text' },
    { ok: false, error: [] },
    { ok: false, error: { code: 'not_supported' } },
    { ok: false, error: { code: 'not_supported', message: '   ' } },
    { ok: false, error: { code: '', message: 'missing code' } },
  ]) {
    nextHandler = async () => badEnvelope
    await assert.rejects(
      () => hub.fabric.execution.scanTree('node-ws', '/repo'),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
      `bad envelope ${JSON.stringify(badEnvelope)} must map to 502 node_scan_tree_failed`,
    )
  }

  // 3f. 504 deadline over real WS when daemon stalls past timeout.
  const hangGate = deferred<unknown>()
  nextHandler = () => hangGate.promise
  await assert.rejects(
    () =>
      scanNodeTree(
        {
          isOnline: (id) => {
            const c = registry.get(id)
            return c !== undefined && c.socket.readyState === WebSocket.OPEN
          },
          supportsEnvScanTree: (id) => registry.get(id)?.capabilities?.envScanTree === true,
          nodePlatformOf: (id) => hub.fabric.execution.nodePlatformOf(id),
          envFor: (id, cwd) => hub.fabric.execution.envFor(id, cwd),
          getNodeEnvRpc: (id) => registry.getNodeEnvRpc(id),
          remoteTimeoutMs: 40,
        },
        'node-ws',
        '/repo',
      ),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'timeout' &&
      e.status === 504 &&
      (e.details as { nodeId?: string } | undefined)?.nodeId === 'node-ws',
  )
  hangGate.resolve({ ok: true, value: { entries: [], truncated: false } })

  // 3g. 499 AbortSignal over real WS while call is in flight.
  const abortGate = deferred<unknown>()
  const abortStarted = deferred<void>()
  nextHandler = () => {
    abortStarted.resolve()
    return abortGate.promise
  }
  const ac = new AbortController()
  const abortedCall = hub.fabric.execution.scanTree('node-ws', '/repo', undefined, ac.signal)
  await abortStarted.promise
  ac.abort()
  await assert.rejects(
    () => abortedCall,
    (e: unknown) => e instanceof HelmxError && e.code === 'aborted' && e.status === 499,
  )
  abortGate.resolve({ ok: true, value: { entries: [], truncated: false } })

  // 4. Real WS mid-call disconnect (`ws.close()` while RPC is in-flight) -> 409 node_offline (never 501 / 502).
  const midCloseGate = deferred<unknown>()
  const midCloseStarted = deferred<void>()
  nextHandler = () => {
    midCloseStarted.resolve()
    return midCloseGate.promise
  }
  const inflightClose = hub.fabric.execution.scanTree('node-ws', '/repo')
  await midCloseStarted.promise
  peer.ws.close(1000, 'mid-call close')
  await assert.rejects(
    () => inflightClose,
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_offline' &&
      e.status === 409 &&
      (e.details as { nodeId?: string } | undefined)?.nodeId === 'node-ws',
  )
  midCloseGate.resolve({ ok: true, value: { entries: [], truncated: false } })

  // 5. Real WS mid-call abrupt drop (`ws.terminate()`) -> 409 node_offline.
  const dropGate = deferred<unknown>()
  const dropStarted = deferred<void>()
  const dropPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: () => {
      dropStarted.resolve()
      return dropGate.promise
    },
  })
  t.onTestFinished(() => dropPeer.close())
  assert.equal(dropPeer.reg.ok, true)
  const inflightDrop = hub.fabric.execution.scanTree('node-ws', '/repo')
  await dropStarted.promise
  dropPeer.ws.terminate()
  await assert.rejects(
    () => inflightDrop,
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )
  dropGate.resolve({ ok: true, value: { entries: [], truncated: false } })

  // 6. Real WS `CLOSING` window BEFORE `close` event fires (`readyState === CLOSING`, still in registry, `$closed === false`):
  //    both pre-call `scanTree` AND racing outbound gateway `post` reject with 409 `node_offline` (never swallowed to `undefined` or 501).
  const closingPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: async () => ({ ok: true, value: { entries: [], truncated: false } }),
  })
  t.onTestFinished(() => closingPeer.close())
  assert.equal(closingPeer.reg.ok, true)

  const closingConn = registry.get('node-ws')
  assert.ok(closingConn !== undefined)
  // Pause client TCP socket so the peer does not echo the CLOSE frame yet, holding server WS deterministically in CLOSING.
  const rawClientSocket = (closingPeer.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  assert.ok(rawClientSocket !== undefined, 'ws client should expose underlying TCP socket')
  rawClientSocket.pause()
  closingConn.socket.close(1000, 'entering-closing-window')
  assert.equal(closingConn.socket.readyState, WebSocket.CLOSING)
  assert.ok(registry.get('node-ws') !== undefined, 'node remains registered until close event fires')
  assert.equal((closingConn.rpc as { readonly $closed?: boolean }).$closed, false, 'birpc is not $closed during CLOSING window')

  // 6a. High-level `fabric.execution.scanTree` sees non-OPEN WS -> 409 node_offline immediately.
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-ws', '/repo'),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )

  // 6b. Even if calls race past pre-check into `ws-gateway` `post` while `readyState === CLOSING`,
  //     `ws-gateway` throws `NodeTransportClosedError` (never swallowed to `undefined`) and `scanNodeTree` maps it to 409.
  assert.equal(closingConn.socket.readyState, WebSocket.CLOSING)
  assert.equal((closingConn.rpc as { readonly $closed?: boolean }).$closed, false)
  const rawClosingCall = closingConn.rpc.envScanTree({ path: '/repo' })
  const scanClosingRace = scanNodeTree(
    {
      isOnline: () => true,
      supportsEnvScanTree: () => true,
      nodePlatformOf: () => 'linux',
      envFor: () => {
        throw new Error('envFor must not be called for remote scanTree')
      },
      getNodeEnvRpc: () => closingConn.rpc,
    },
    'node-ws',
    '/repo',
  )
  await assert.rejects(
    () => rawClosingCall,
    (e: unknown) => e instanceof NodeTransportClosedError && e.readyState === WebSocket.CLOSING,
  )
  await assert.rejects(
    () => scanClosingRace,
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )
  rawClientSocket.resume()
  closingPeer.close()

  // 7. Declared `capabilities.envScanTree: true` over real WS, yet remote omits the handler (lying handshake):
  //    never guessed as 501 from `{}` or `undefined` — surfaces as 502 `node_scan_tree_failed`.
  const lyingPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-ws',
    secret: 'secret-ws',
    capabilities: { upgrades: true, envScanTree: true },
    // Deliberately omit `envScanTree` handler despite advertising the capability.
  })
  t.onTestFinished(() => lyingPeer.close())
  assert.equal(lyingPeer.reg.ok, true)
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-ws', '/repo'),
    (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
  )
  lyingPeer.close()

  // 8. Never infer missing method from RPC rejection error text or `undefined` rejection when capability is declared:
  //    both map strictly to 502 `node_scan_tree_failed`; birpc timeout maps to 504 `timeout`.
  for (const rejection of [
    new Error('[birpc] function "envScanTree" not found'),
    undefined,
  ]) {
    await assert.rejects(
      () =>
        scanNodeTree(
          {
            isOnline: () => true,
            supportsEnvScanTree: () => true,
            nodePlatformOf: () => 'linux',
            envFor: () => {
              throw new Error('envFor must not be called')
            },
            getNodeEnvRpc: () =>
              ({
                envScanTree: async () => {
                  throw rejection
                },
              }) as never,
          },
          'node-a',
          '/repo',
        ),
      (e: unknown) => e instanceof HelmxError && e.code === 'node_scan_tree_failed' && e.status === 502,
    )
  }
  await assert.rejects(
    () =>
      scanNodeTree(
        {
          isOnline: () => true,
          supportsEnvScanTree: () => true,
          nodePlatformOf: () => 'linux',
          envFor: () => {
            throw new Error('envFor must not be called')
          },
          getNodeEnvRpc: () =>
            ({
              envScanTree: async () => {
                throw new Error('[birpc] timeout on calling "envScanTree"')
              },
            }) as never,
        },
        'node-a',
        '/repo',
      ),
    (e: unknown) => e instanceof HelmxError && e.code === 'timeout' && e.status === 504,
  )

  // Allow microtasks from deferred ws.terminate() to settle and verify zero unhandled rejections.
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(unhandled, [], 'no unhandled rejections may leak from WS close/closing/timeout paths')
})

test('ws-gateway: NodeTransportClosedError stays package-internal and closed inbound replies absorb cleanly without unhandledRejection', async (t) => {
  assert.equal(
    Object.prototype.hasOwnProperty.call(envfabricPublic, 'NodeTransportClosedError'),
    false,
    'NodeTransportClosedError must not be exported on @helmx/envfabric public barrel',
  )

  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  const authGate = deferred<boolean>()
  const authStarted = deferred<void>()
  const logs: string[] = []
  const registry = new NodeRegistry({
    authenticate: async () => {
      authStarted.resolve()
      return await authGate.promise
    },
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
  const gateway = attachNodeWsGateway(server, {
    registry,
    log: (msg) => logs.push(msg),
  })
  t.onTestFinished(async () => {
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  // 1. Peer disconnects mid-auth so inbound `register` reply hits a CLOSED socket:
  //    must absorb once (no second post({ e }), no double dispatch-failed log, zero unhandledRejection).
  const ws1 = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/node?nodeId=node-closed-reply`)
  await new Promise<void>((resolve, reject) => {
    ws1.once('open', () => resolve())
    ws1.once('error', reject)
  })
  const ws1Closed = new Promise<void>((resolve) => ws1.once('close', () => resolve()))
  ws1.send(
    JSON.stringify({
      t: 'q',
      i: 'req-closed-1',
      m: 'register',
      a: [
        {
          nodeId: 'node-closed-reply',
          token: 'node-closed-reply:secret',
          hostname: 'box',
          platform: 'linux',
          capabilities: { upgrades: true, pipeProcess: true, envScanTree: true },
        },
      ],
    }),
  )
  await authStarted.promise
  ws1.terminate()
  await ws1Closed
  // Wait briefly for server-side close event to fire before auth resolves.
  await new Promise((r) => setTimeout(r, 20))
  authGate.resolve(true)
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(
    logs.filter((line) => line.includes('node RPC transport error (register)')).length,
    1,
    `expected exactly one inbound transport error log (no duplicate birpc error-reply post); got ${JSON.stringify(logs)}`,
  )
  assert.equal(
    logs.filter((line) => line.includes('node RPC dispatch failed')).length,
    0,
    `closed-socket inbound reply failure must be absorbed cleanly without dispatch-failed log; got ${JSON.stringify(logs)}`,
  )

  // 2. Invalid registration (routedNodeId mismatch) calls ws.close(4003) before reply:
  //    must also settle cleanly with zero unhandledRejection and no dispatch-failed log.
  const ws2 = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/node?nodeId=node-expected`)
  await new Promise<void>((resolve, reject) => {
    ws2.once('open', () => resolve())
    ws2.once('error', reject)
  })
  const ws2Closed = new Promise<void>((resolve) => ws2.once('close', () => resolve()))
  ws2.send(
    JSON.stringify({
      t: 'q',
      i: 'req-mismatch-1',
      m: 'register',
      a: [
        {
          nodeId: 'node-other',
          token: 'node-other:secret',
          hostname: 'box',
          platform: 'linux',
          capabilities: { upgrades: true, pipeProcess: true, envScanTree: true },
        },
      ],
    }),
  )
  await ws2Closed
  await new Promise((r) => setTimeout(r, 30))

  assert.equal(
    logs.filter((line) => line.includes('node RPC dispatch failed')).length,
    0,
    `closing-socket invalid registration reply must not emit dispatch-failed; got ${JSON.stringify(logs)}`,
  )
  assert.deepEqual(unhandled, [], 'closed/closing inbound reply failures must never leak unhandledRejection')
})

test('ws-gateway & scanTree: async ws.send callback failures propagate immediately (502 online / 409 closing / safe after close or abort) and in-flight CLOSING window yields 409 at deadline while abort stays 499', async (t) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  t.onTestFinished(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  const hub = await startTestHub('node-async-io', 'secret-async-io')
  t.onTestFinished(async () => {
    await hub.close()
  })
  const registry = testRegistryOf(hub.fabric)

  const makeScanDeps = (remoteTimeoutMs: number) => ({
    isOnline: (id: string) => {
      const c = registry.get(id)
      return c !== undefined && c.socket.readyState === WebSocket.OPEN
    },
    supportsEnvScanTree: (id: string) => registry.get(id)?.capabilities?.envScanTree === true,
    nodePlatformOf: (id: string) => hub.fabric.execution.nodePlatformOf(id),
    envFor: (id: string, cwd: string) => hub.fabric.execution.envFor(id, cwd),
    getNodeEnvRpc: (id: string) => registry.getNodeEnvRpc(id),
    remoteTimeoutMs,
  })

  // 1. P1: Async `ws.send(data, cb)` write failures on an OPEN socket (nextTick / microtask / timer / sync-cb)
  //    must propagate immediately as 502 (NEVER hang until 55ms/30s deadline -> 504), keep socket healthy, and leak 0 unhandledRejections.
  let nextHandler: (input: unknown) => Promise<unknown> = async () => ({
    ok: true,
    value: { entries: [{ relPath: 'alive.md', size: 5, mtimeMs: 1 }], truncated: false },
  })
  const peer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-async-io',
    secret: 'secret-async-io',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: (input) => nextHandler(input),
  })
  t.onTestFinished(() => peer.close())
  assert.equal(peer.reg.ok, true)

  const conn = registry.get('node-async-io')
  assert.ok(conn !== undefined)
  const originalSend = conn.socket.send.bind(conn.socket)

  for (const [label, scheduleCb] of [
    ['nextTick', (cb: (err?: Error) => void) => process.nextTick(() => cb(new Error('EPIPE nextTick write failure')))],
    ['microtask', (cb: (err?: Error) => void) => queueMicrotask(() => cb(new Error('EPIPE microtask write failure')))],
    ['timer', (cb: (err?: Error) => void) => setTimeout(() => cb(new Error('EPIPE timer write failure')), 5)],
    ['sync-cb', (cb: (err?: Error) => void) => cb(new Error('EPIPE sync-cb write failure'))],
  ] as const) {
    conn.socket.send = ((_data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
      const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
      assert.equal(typeof cb, 'function', `ws-gateway must pass write completion callback to ws.send (${label})`)
      scheduleCb(cb!)
    }) as typeof conn.socket.send
    try {
      await assert.rejects(
        () => scanNodeTree(makeScanDeps(55), 'node-async-io', '/repo'),
        (e: unknown) =>
          e instanceof HelmxError &&
          e.code === 'node_scan_tree_failed' &&
          e.status === 502 &&
          String((e.details as { cause?: string } | undefined)?.cause).includes(`EPIPE ${label} write failure`),
        `async ws.send callback failure (${label}) must map immediately to 502, never 504 timeout`,
      )
    } finally {
      conn.socket.send = originalSend
    }
    assert.equal(conn.socket.readyState, WebSocket.OPEN, `online async send error (${label}) must leave OPEN socket healthy`)
  }

  // Confirm connection still works normally after transient online send errors.
  const healthySnap = await hub.fabric.execution.scanTree('node-async-io', '/repo')
  assert.deepEqual(
    healthySnap.entries.map((entry) => entry.relPath),
    ['alive.md'],
  )

  // 1b. Concurrent isolation: two simultaneous `envScanTree` calls on the same connection where only the
  //     first fails its async `ws.send` callback -> first rejects 502, second still completes normally.
  const secondCallGate = deferred<unknown>()
  nextHandler = async (input) => {
    const req = input as { path?: string }
    if (req.path === '/repo-ok') return await secondCallGate.promise
    return { ok: true, value: { entries: [{ relPath: 'unexpected.md', size: 1, mtimeMs: 1 }], truncated: false } }
  }
  let sendOrdinal = 0
  let firstWriteCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    sendOrdinal += 1
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
    if (sendOrdinal === 1) {
      firstWriteCb = cb
      return
    }
    originalSend(data as never, cb as never)
  }) as typeof conn.socket.send
  const concurrentFail = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo-fail')
  const concurrentOk = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo-ok')
  conn.socket.send = originalSend
  assert.equal(typeof firstWriteCb, 'function')
  firstWriteCb!(new Error('EPIPE concurrent call 1'))
  await assert.rejects(
    () => concurrentFail,
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_scan_tree_failed' &&
      e.status === 502 &&
      String((e.details as { cause?: string } | undefined)?.cause).includes('EPIPE concurrent call 1'),
  )
  secondCallGate.resolve({
    ok: true,
    value: { entries: [{ relPath: 'second-ok.md', size: 9, mtimeMs: 2 }], truncated: false },
  })
  const secondSnap = await concurrentOk
  assert.deepEqual(
    secondSnap.entries.map((entry) => entry.relPath),
    ['second-ok.md'],
  )

  // 1c. Same-turn ordering between real WS `message` reply and `ws.send` error callback:
  //     - reply processed first (gateway's `message` listener runs before trailing listener) -> 200 snapshot wins;
  //     - write error fires first (`prependOnceListener` runs before gateway's `message` listener) -> 502 wins;
  //     - post-await delayed write error -> ignored with zero unhandledRejection.
  nextHandler = async () => ({
    ok: true,
    value: { entries: [{ relPath: 'same-turn-reply.md', size: 4, mtimeMs: 3 }], truncated: false },
  })
  let sameTurnAfterReplyCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    sameTurnAfterReplyCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
    originalSend(data as never)
  }) as typeof conn.socket.send
  conn.socket.once('message', () => {
    sameTurnAfterReplyCb?.(new Error('same-turn EPIPE after reply'))
  })
  const sameTurnReplySnap = await hub.fabric.execution.scanTree('node-async-io', '/repo-same-turn-reply')
  conn.socket.send = originalSend
  assert.equal(typeof sameTurnAfterReplyCb, 'function')
  assert.deepEqual(
    sameTurnReplySnap.entries.map((entry) => entry.relPath),
    ['same-turn-reply.md'],
  )

  let sameTurnBeforeReplyCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    sameTurnBeforeReplyCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
    originalSend(data as never)
  }) as typeof conn.socket.send
  conn.socket.prependOnceListener('message', () => {
    sameTurnBeforeReplyCb?.(new Error('same-turn EPIPE before reply'))
  })
  await assert.rejects(
    () => hub.fabric.execution.scanTree('node-async-io', '/repo-same-turn-write-first'),
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_scan_tree_failed' &&
      e.status === 502 &&
      String((e.details as { cause?: string } | undefined)?.cause).includes('same-turn EPIPE before reply'),
  )
  conn.socket.send = originalSend
  assert.equal(conn.socket.readyState, WebSocket.OPEN)

  let delayedReplyCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    delayedReplyCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
    originalSend(data as never)
  }) as typeof conn.socket.send
  const fastSnap = await hub.fabric.execution.scanTree('node-async-io', '/repo-fast')
  conn.socket.send = originalSend
  assert.deepEqual(
    fastSnap.entries.map((entry) => entry.relPath),
    ['same-turn-reply.md'],
  )
  assert.equal(typeof delayedReplyCb, 'function')
  delayedReplyCb!(new Error('late EPIPE after reply'))
  await new Promise((r) => setTimeout(r, 15))

  // 2. P1 race: explicit abort (499) settles BEFORE delayed `ws.send` error callback fires -> 499 and 0 unhandledRejections.
  let lateAbortCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((_data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    lateAbortCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
  }) as typeof conn.socket.send
  const abortController = new AbortController()
  const abortedDuringWrite = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo', undefined, abortController.signal)
  assert.equal(typeof lateAbortCb, 'function')
  abortController.abort()
  await assert.rejects(
    () => abortedDuringWrite,
    (e: unknown) => e instanceof HelmxError && e.code === 'aborted' && e.status === 499,
  )
  conn.socket.send = originalSend
  // Now deliver the late write failure after the call was already aborted and cleaned up.
  lateAbortCb!(new Error('late EPIPE after abort'))
  await new Promise((r) => setTimeout(r, 15))

  // 3. P1 race: socket `close` / `$close()` arrives BEFORE delayed `ws.send` error callback fires -> 409 and 0 unhandledRejections.
  let lateCloseCb: ((err?: Error) => void) | undefined
  conn.socket.send = ((_data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    lateCloseCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
  }) as typeof conn.socket.send
  const inflightBeforeClose = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo')
  assert.equal(typeof lateCloseCb, 'function')
  peer.ws.terminate()
  await assert.rejects(
    () => inflightBeforeClose,
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
  )
  // Deliver delayed write error AFTER `$close()` already cleared pending calls.
  lateCloseCb!(new Error('late EPIPE after close'))
  await new Promise((r) => setTimeout(r, 20))

  // 3b. P1 race: async `ws.send` error callback fires while socket is in CLOSING (before `close` event / `$closed=false`) -> 409 node_offline.
  const closingCbPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-async-io',
    secret: 'secret-async-io',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: async () => ({ ok: true, value: { entries: [], truncated: false } }),
  })
  t.onTestFinished(() => closingCbPeer.close())
  assert.equal(closingCbPeer.reg.ok, true)
  const closingCbConn = registry.get('node-async-io')
  assert.ok(closingCbConn !== undefined)
  const closingCbTcp = (closingCbPeer.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  assert.ok(closingCbTcp !== undefined)
  let pendingClosingCb: ((err?: Error) => void) | undefined
  closingCbConn.socket.send = ((_data: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
    pendingClosingCb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as ((err?: Error) => void) | undefined
  }) as typeof closingCbConn.socket.send
  const closingCbCall = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo')
  assert.equal(typeof pendingClosingCb, 'function')
  closingCbTcp.pause()
  closingCbConn.socket.close(1000, 'closing-during-write')
  assert.equal(closingCbConn.socket.readyState, WebSocket.CLOSING)
  assert.equal((closingCbConn.rpc as { readonly $closed?: boolean }).$closed, false)
  pendingClosingCb!(new Error('EPIPE while closing'))
  await assert.rejects(
    () => closingCbCall,
    (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
    'async ws.send error while socket is CLOSING must report 409 node_offline immediately',
  )
  closingCbTcp.resume()
  closingCbPeer.close()
  await new Promise((r) => setTimeout(r, 20))

  // 4. P2: In-flight RPC already received by daemon, peer pauses TCP read stream, Hub calls `ws.close()` entering
  //    pure CLOSING window (`readyState=2`, `$closed=false`), and injected 55ms deadline expires -> 409 node_offline (NOT 504).
  const receivedInflight = deferred<void>()
  const stalledInflight = deferred<unknown>()
  const closingInflightPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-async-io',
    secret: 'secret-async-io',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: () => {
      receivedInflight.resolve()
      return stalledInflight.promise
    },
  })
  t.onTestFinished(() => closingInflightPeer.close())
  assert.equal(closingInflightPeer.reg.ok, true)

  const closingInflightConn = registry.get('node-async-io')
  assert.ok(closingInflightConn !== undefined)
  const inflightClosingCall = scanNodeTree(makeScanDeps(55), 'node-async-io', '/repo')
  await receivedInflight.promise

  const closingClientTcp = (closingInflightPeer.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  assert.ok(closingClientTcp !== undefined)
  closingClientTcp.pause()
  closingInflightConn.socket.close(1000, 'inflight-closing-window')
  assert.equal(closingInflightConn.socket.readyState, WebSocket.CLOSING)
  assert.equal((closingInflightConn.rpc as { readonly $closed?: boolean }).$closed, false)

  await assert.rejects(
    () => inflightClosingCall,
    (e: unknown) =>
      e instanceof HelmxError &&
      e.code === 'node_offline' &&
      e.status === 409 &&
      (e.details as { nodeId?: string } | undefined)?.nodeId === 'node-async-io',
    'in-flight RPC whose connection entered CLOSING before deadline must report 409 node_offline, never 504 timeout',
  )
  assert.equal(closingInflightConn.socket.readyState, WebSocket.CLOSING)
  assert.equal((closingInflightConn.rpc as { readonly $closed?: boolean }).$closed, false)

  // Resume and close cleanly before testing explicit abort inside CLOSING window.
  closingClientTcp.resume()
  stalledInflight.resolve({ ok: true, value: { entries: [], truncated: false } })
  closingInflightPeer.close()
  await new Promise((r) => setTimeout(r, 20))

  // 5. P2 companion: explicit AbortSignal during in-flight CLOSING window still reports 499 aborted (never 409 or 504).
  const receivedAbortClosing = deferred<void>()
  const stalledAbortClosing = deferred<unknown>()
  const abortClosingPeer = await connectFakeScanNode(hub.wsUrl, {
    nodeId: 'node-async-io',
    secret: 'secret-async-io',
    capabilities: { upgrades: true, envScanTree: true },
    envScanTree: () => {
      receivedAbortClosing.resolve()
      return stalledAbortClosing.promise
    },
  })
  t.onTestFinished(() => abortClosingPeer.close())
  assert.equal(abortClosingPeer.reg.ok, true)

  const abortClosingConn = registry.get('node-async-io')
  assert.ok(abortClosingConn !== undefined)
  const acClosing = new AbortController()
  const inflightAbortClosing = scanNodeTree(makeScanDeps(500), 'node-async-io', '/repo', undefined, acClosing.signal)
  await receivedAbortClosing.promise

  const abortClientTcp = (abortClosingPeer.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  assert.ok(abortClientTcp !== undefined)
  abortClientTcp.pause()
  abortClosingConn.socket.close(1000, 'closing-then-abort')
  assert.equal(abortClosingConn.socket.readyState, WebSocket.CLOSING)
  assert.equal((abortClosingConn.rpc as { readonly $closed?: boolean }).$closed, false)

  acClosing.abort()
  await assert.rejects(
    () => inflightAbortClosing,
    (e: unknown) => e instanceof HelmxError && e.code === 'aborted' && e.status === 499,
    'explicit AbortSignal during in-flight CLOSING window must preserve 499 aborted',
  )
  abortClientTcp.resume()
  stalledAbortClosing.resolve({ ok: true, value: { entries: [], truncated: false } })
  abortClosingPeer.close()

  await new Promise((r) => setTimeout(r, 25))
  assert.deepEqual(unhandled, [], 'async ws.send callbacks, close races, and CLOSING deadline/abort paths must leak zero unhandledRejections')
})
