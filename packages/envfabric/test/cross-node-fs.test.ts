import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { WebSocket } from 'ws'
import { HelmxError } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { attachNodeWsGateway, createScopedNodeFs, createTargetLock, scanNodeTree, type EnvFabric, type NodeRegistry } from '../src/index.js'
import * as envfabricPublic from '../src/index.js'
import { NodeTransportClosedError } from '../src/ws-gateway.js'
import {
  connectRawBirpcNode, createTestFabric, createTestRegistry, detailsOf, isHelmx, listenHttpServer,
  makeRemoteMockEnv, openWs, readWebStream, rejectsHelmx, sendWsFrame, startTestHub, trackUnhandled, type MockFsEntry,
} from './helpers/envfabric-fixtures.js'

type SendCb = (err?: Error) => void
const sendCbOf = (a?: unknown, b?: unknown): SendCb | undefined => (typeof a === 'function' ? a : b) as SendCb | undefined
const emptySnap = { ok: true, value: { entries: [], truncated: false } }

function enterClosingWindow(peer: { ws: WebSocket }, conn: { socket: WebSocket; rpc: unknown }, reason: string) {
  const tcp = (peer.ws as unknown as { _socket?: { pause(): void; resume(): void } })._socket
  assert.ok(tcp !== undefined)
  tcp.pause()
  conn.socket.close(1000, reason)
  assert.equal(conn.socket.readyState, WebSocket.CLOSING)
  assert.equal((conn.rpc as { readonly $closed?: boolean }).$closed, false)
  return tcp
}

const liveScanDeps = (fabric: EnvFabric, registry: NodeRegistry, remoteTimeoutMs: number) => ({
  isOnline: (id: string) => { const c = registry.get(id); return c !== undefined && c.socket.readyState === WebSocket.OPEN },
  supportsEnvScanTree: (id: string) => registry.get(id)?.capabilities?.envScanTree === true,
  nodePlatformOf: (id: string) => fabric.execution.nodePlatformOf(id),
  envFor: (id: string, cwd: string) => fabric.execution.envFor(id, cwd),
  getNodeEnvRpc: (id: string) => registry.getNodeEnvRpc(id),
  remoteTimeoutMs,
})

const mockScanDeps = (getRpc: () => unknown) => ({
  isOnline: () => true, supportsEnvScanTree: () => true, nodePlatformOf: () => 'linux',
  envFor: () => { throw new Error('envFor must not be called') }, getNodeEnvRpc: () => getRpc() as never,
})

test('scanTree: 0ms offline fail-fast, real remote envScanTree RPC, 501 without capability, and snapshot validation', async (t) => {
  const root = useTempDir(t, 'helmx-scan-tree-rpc-')
  await mkdir(path.join(root, 'sub', 'deep'), { recursive: true })
  await mkdir(path.join(root, 'node_modules'), { recursive: true })
  await writeFile(path.join(root, 'a.md'), 'alpha', 'utf8')
  await writeFile(path.join(root, 'sub', 'deep', 'b.md'), 'beta', 'utf8')
  await writeFile(path.join(root, 'sub', 'c.txt'), 'gamma', 'utf8')
  await writeFile(path.join(root, 'node_modules', 'ignore.md'), 'ignored', 'utf8')
  await symlink(path.join(root, 'a.md'), path.join(root, 'sym.md'))

  const hub = await startTestHub(t, 'node-scan', 'secret-scan')
  const t0 = Date.now()
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-scan', root), 'node_offline', 409)
  assert.ok(Date.now() - t0 < 2000)

  const daemon = await hub.startDaemon()
  const remoteTree = await hub.fabric.execution.scanTree('node-scan', root, { ignoreDirs: ['node_modules'], extensions: ['.md'] })
  assert.equal(remoteTree.truncated, false)
  assert.deepEqual(remoteTree.entries.map((e) => e.relPath), ['a.md', 'sub/deep/b.md'])
  await daemon.close()

  const legacyHub = await startTestHub(t, 'node-legacy', 'secret-legacy')
  const listDirCalls: string[] = []
  const legacyPeer = await connectRawBirpcNode(t, legacyHub.wsUrl, {
    nodeId: 'node-legacy', secret: 'secret-legacy', version: '0.1.0',
    handlers: { envListDir: async (input: { path: string }) => { listDirCalls.push(input.path); return { ok: true, value: [] } } },
  })
  assert.equal(legacyPeer.reg.ok, true)
  const framesBefore = legacyPeer.receivedFrames.length
  await rejectsHelmx(
    () => legacyHub.fabric.execution.scanTree('node-legacy', '/vault', { ignoreDirs: ['node_modules'], extensions: ['.md'] }),
    'node_capability_unsupported', 501,
    (e) => detailsOf(e)['nodeId'] === 'node-legacy' && detailsOf(e)['capability'] === 'envScanTree' && detailsOf(e)['cause'] === undefined,
  )
  assert.equal(legacyPeer.receivedFrames.length, framesBefore)
  assert.deepEqual(listDirCalls, [])

  const okSnap = await scanNodeTree(
    mockScanDeps(() => ({ envScanTree: async () => ({ ok: true, value: { entries: [{ relPath: 'sub\\note.md', size: 12, mtimeMs: 1000, extra: 'future' }], truncated: false, outer: 42 } }) })),
    'node-a', '/repo',
  )
  assert.deepEqual(okSnap, { entries: [{ relPath: 'sub/note.md', size: 12, mtimeMs: 1000 }], truncated: false })
  for (const invalid of [
    { entries: [{ relPath: 'bad\u0000path.md', size: 1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: '', size: 1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: -1, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: Number.NaN, mtimeMs: 1 }], truncated: false },
    { entries: [{ relPath: 'a.md', size: 1, mtimeMs: Number.POSITIVE_INFINITY }], truncated: false },
    { entries: 'not-an-array', truncated: false },
  ]) {
    await rejectsHelmx(() => scanNodeTree(mockScanDeps(() => ({ envScanTree: async () => ({ ok: true, value: invalid }) })), 'node-a', '/repo'), 'node_scan_tree_failed', 502)
  }
})

test('scanTree synchronous cancellation wins over a queued RPC reply', async () => {
  const controller = new AbortController()
  const deps = mockScanDeps(() => ({ envScanTree: async () => emptySnap }))
  const scan = scanNodeTree(deps, 'node-a', '/repo', undefined, controller.signal)
  controller.abort()
  await rejectsHelmx(scan, 'aborted', 499)
})

test('withTargetLock + ScopedNodeFs (mocked remote Windows D:\\Docs + offline fail-fast)', async (t) => {
  const winLock = createTargetLock({ nodePlatformOf: (id) => (id === 'win-node' ? 'win32' : process.platform) })
  const order: string[] = []
  const gate = deferred<void>()
  const p1 = winLock({ nodeId: 'win-node', path: 'D:\\Docs\\Note.md' }, async () => { order.push('first-enter'); await gate.promise; order.push('first-exit') })
  const p2 = winLock({ nodeId: 'win-node', path: 'd:/docs/note.md' }, async () => { order.push('second-run') })
  const p3 = winLock({ nodeId: 'win-node', path: '/mnt/d/Docs/note.md' }, async () => { order.push('third-run') })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(order, ['first-enter'])
  gate.resolve()
  await Promise.all([p1, p2, p3])
  assert.deepEqual(order, ['first-enter', 'first-exit', 'second-run', 'third-run'])

  // Mocked remote Windows target + offline 0ms fail-fast across all methods
  let online = false
  const winFiles = new Map<string, MockFsEntry>([
    ['d:\\docs', { kind: 'directory', canonical: 'D:\\Docs' }],
    ['d:\\docs\\sub', { kind: 'directory', canonical: 'D:\\Docs\\sub' }],
    ['d:\\docs\\sub\\note.md', { kind: 'file', bytes: new TextEncoder().encode('hello windows'), canonical: 'D:\\Docs\\sub\\note.md' }],
    ['d:\\docs\\escape.txt', { kind: 'symlink', canonical: 'C:\\Windows\\win.ini' }],
  ])
  const winEnv = makeRemoteMockEnv('win-box', 'win32', winFiles)
  const winFs = createScopedNodeFs(
    { isOnline: () => online, nodePlatformOf: () => 'win32', envFor: () => winEnv, scanTree: async () => ({ entries: [{ relPath: 'sub/note.md', size: 13, mtimeMs: 12345 }], truncated: false }), withTargetLock: createTargetLock({ nodePlatformOf: () => 'win32' }) },
    { nodeId: 'win-box', rootPath: 'D:\\Docs' },
  )
  for (const op of [
    () => winFs.canonicalRoot(), () => winFs.stat('sub/note.md'), () => winFs.readText('sub/note.md'),
    () => winFs.writeTextCas('sub/note.md', 'x'), () => winFs.updateTextCas('sub/note.md', ({ content }) => content),
    () => winFs.editText('sub/note.md', [{ oldText: 'hello', newText: 'hi' }]), () => winFs.createExclusive('sub/new.md', 'x'),
    () => winFs.writeBinary('sub/a.bin', new Uint8Array([1])), () => winFs.openBinaryStream('sub/note.md'),
    () => winFs.removeFile('sub/note.md'), () => winFs.listDir(''), () => winFs.scanTree(),
  ]) await rejectsHelmx(op, 'node_offline', 409)
  online = true
  assert.equal(await winFs.canonicalRoot(), 'D:\\Docs')
  assert.equal((await winFs.readText('sub/note.md')).content, 'hello windows')
  await rejectsHelmx(() => winFs.readText('escape.txt'), 'path_escape', 403)
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\nwindows-pdf')
  await winFs.writeBinary('sub/doc.pdf', pdfBytes)
  const pdfStream = await winFs.openBinaryStream('sub/doc.pdf')
  assert.equal(pdfStream.mimeType, 'application/pdf'); assert.equal(pdfStream.inlineSafe, true)
  assert.deepEqual((await readWebStream(pdfStream.stream)).bytes, pdfBytes)
  await pdfStream.close()
})

test.for(['local', 'scoped-node'] as const)('scoped filesystem and command cancellation on %s', async (nodeId, t) => {
  const base = useTempDir(t, 'helmx-scoped-fs-local-')
  const [vaultRoot, outsideDir] = [path.join(base, 'vault'), path.join(base, 'outside')]
  await mkdir(vaultRoot, { recursive: true }); await mkdir(outsideDir, { recursive: true })
  await writeFile(path.join(outsideDir, 'secret.txt'), 'top-secret', 'utf8')

  const hub = nodeId === 'local' ? undefined : await startTestHub(t, nodeId, 'scoped', 'all')
  await hub?.startDaemon()
  const { execution, control } = hub?.fabric ?? createTestFabric(t)
  const fs = execution.scopedFs({ nodeId, rootPath: vaultRoot })
  assert.ok(path.isAbsolute(await fs.canonicalRoot()))

  const created = await fs.createExclusive('notes/hello.md', 'version 1', { mkdirParents: true })
  assert.equal(created.size, 9); assert.equal(created.sha256.length, 64)
  await rejectsHelmx(() => fs.createExclusive('notes/hello.md', 'duplicate'), 'already_exists', 409)

  const read1 = await fs.readText('notes/hello.md')
  assert.equal(read1.content, 'version 1'); assert.equal(read1.sha256, created.sha256)
  await assert.rejects(() => fs.readText('notes/hello.md', { maxBytes: 4 }), (e: unknown) => e instanceof HelmxError && e.status === 413)

  await rejectsHelmx(() => fs.writeTextCas('notes/hello.md', 'version 2', { expectedSha256: '0'.repeat(64) }), 'conflict', 409)
  const updated = await fs.writeTextCas('notes/hello.md', 'version 2', { expectedSha256: read1.sha256 })
  assert.notEqual(updated.sha256, read1.sha256)
  assert.equal((await fs.readText('notes/hello.md')).content, 'version 2')

  await fs.createExclusive('notes/occupied.md', 'taken')
  await rejectsHelmx(() => fs.renameFile('notes/hello.md', 'notes/occupied.md'), 'already_exists', 409)
  assert.equal((await fs.renameFile('notes/hello.md', 'archive/renamed.md', { mkdirParents: true })).size, 9)
  assert.equal((await fs.readText('archive/renamed.md')).content, 'version 2')
  await fs.renameFile('archive/renamed.md', 'notes/hello.md')
  await fs.removeFile('notes/occupied.md')

  await fs.createDir('folders/empty-a', { recursive: true })
  await fs.createDir('folders/empty-a', { recursive: true })
  await rejectsHelmx(() => fs.createDir('folders/empty-a', { recursive: false }), 'already_exists', 409)
  await fs.createDir('folders/empty-b')
  const withDirs = await fs.scanTree({ includeDirs: true, extensions: ['.md'] })
  for (const d of ['folders', 'folders/empty-a', 'folders/empty-b']) assert.ok(withDirs.dirs?.includes(d))

  await rejectsHelmx(() => fs.renameDir('folders', 'folders/empty-a/nested'), 'validation_error', 400)
  await rejectsHelmx(() => fs.renameDir('folders/empty-a', 'folders/empty-b'), 'already_exists', 409)
  await fs.createExclusive('folders/empty-a/inside.md', 'inside')
  await fs.renameDir('folders/empty-a', 'folders/moved-a')
  assert.equal((await fs.readText('folders/moved-a/inside.md')).content, 'inside')
  await rejectsHelmx(() => fs.removeDir('folders/moved-a', { recursive: false }), 'directory_not_empty', 409)
  await fs.removeDir('folders/empty-b', { recursive: false })
  await fs.removeDir('folders', { recursive: true })
  await fs.removeDir('archive', { recursive: false })

  // The test project targets ES2023, before the resizable ArrayBuffer declarations.
  const buffer = Reflect.construct(ArrayBuffer, [3, { maxByteLength: 8 }]) as ArrayBuffer & { resize(size: number): void }
  const bytes = new Uint8Array(buffer, 1)
  const original = Buffer.from([1, 2])
  bytes.set(original)
  const pending = fs.writeBinary('snapshot.bin', bytes, { maxBytes: original.length })
  buffer.resize(8)
  bytes.fill(9)
  const written = await pending
  assert.deepEqual(await readFile(path.join(vaultRoot, 'snapshot.bin')), original)
  assert.equal(written.size, original.length)
  assert.equal(written.sha256, hash('sha256', original))
  await rejectsHelmx(fs.writeBinary('snapshot.bin', bytes, { maxBytes: original.length }), 'payload_too_large', 413)

  const pngPayload = new Uint8Array(20 * 1024)
  pngPayload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  for (let i = 8; i < pngPayload.byteLength; i += 1) pngPayload[i] = i & 0xff
  assert.equal((await fs.writeBinary('assets/chart.png', pngPayload, { mkdirParents: true })).size, pngPayload.byteLength)
  const streamRes = await fs.openBinaryStream('assets/chart.png', { chunkBytes: 4096 })
  assert.deepEqual({ size: streamRes.size, mimeType: streamRes.mimeType, inlineSafe: streamRes.inlineSafe, headLen: streamRes.headBytes.byteLength }, { size: pngPayload.byteLength, mimeType: 'image/png', inlineSafe: true, headLen: 4096 })
  const collected = await readWebStream(streamRes.stream)
  assert.ok(collected.chunks.length >= 5); assert.deepEqual(collected.bytes, pngPayload)
  await streamRes.close()

  const transfer = new AbortController()
  const interrupted = await fs.openBinaryStream('assets/chart.png', { chunkBytes: 4096, signal: transfer.signal })
  const reader = interrupted.stream.getReader()
  assert.deepEqual((await reader.read()).value, pngPayload.slice(0, 4096))
  transfer.abort()
  await rejectsHelmx(reader.read(), 'aborted', 499, e => detailsOf(e)['path'] === 'assets/chart.png')
  await interrupted.close()

  await fs.writeBinary('assets/fake.png', new TextEncoder().encode('<svg><script>alert(1)</script></svg>'))
  const svgStream = await fs.openBinaryStream('assets/fake.png')
  assert.equal(svgStream.mimeType, 'image/svg+xml'); assert.equal(svgStream.inlineSafe, false)
  await svgStream.close()

  await symlink(path.join(outsideDir, 'secret.txt'), path.join(vaultRoot, 'escape-file.txt'))
  await symlink(outsideDir, path.join(vaultRoot, 'escape-dir'))
  await symlink(path.join(vaultRoot, 'nonexistent'), path.join(vaultRoot, 'dangling.txt'))
  await symlink(path.join(vaultRoot, 'notes', 'hello.md'), path.join(vaultRoot, 'inner-link.md'))
  for (const op of [
    () => fs.readText('escape-file.txt'), () => fs.readText('escape-dir/secret.txt'), () => fs.stat('escape-file.txt'),
    () => fs.writeTextCas('escape-file.txt', 'overwrite'), () => fs.writeTextCas('escape-dir/new.txt', 'overwrite'),
    () => fs.writeTextCas('dangling.txt', 'overwrite'), () => fs.openBinaryStream('escape-file.txt'),
    () => fs.openBinaryStream('inner-link.md'), () => fs.removeFile('escape-file.txt'), () => fs.removeFile('inner-link.md'),
    () => fs.createDir('escape-dir/nested'), () => fs.renameDir('escape-dir', 'escaped-renamed'), () => fs.removeDir('escape-dir'),
  ]) await rejectsHelmx(op, 'path_escape', 403)
  for (const bad of ['../secret.txt', '/etc/passwd', 'a\\b.md', 'C:foo.md', 'a//b.md', 'a\u0000b']) {
    await rejectsHelmx(() => fs.readText(bad), 'validation_error', 400)
  }
  assert.ok((await fs.listDir('')).some((e) => e.relPath === 'notes' && e.kind === 'directory'))
  assert.deepEqual((await fs.scanTree({ extensions: ['.md'] })).entries.map((e) => e.relPath), ['notes/hello.md'])
  await fs.removeFile('notes/hello.md')
  await rejectsHelmx(() => fs.stat('notes/hello.md'), 'not_found', 404)

  const env = execution.envFor(nodeId, vaultRoot)
  const stop = new AbortController()
  const command = [process.execPath, '-e', 'console.log("ready");setInterval(()=>{},1000)']
  const result = await env.exec(command, {
    timeout: 10,
    onOutput: text => { if (text.includes('ready')) stop.abort() },
  }, withAbortSignal(stop.signal, BACKGROUND_CONTEXT))
  assert.ok(stop.signal.aborted && !result.ok)
  assert.equal(result.error.code, 'aborted')
  assert.equal(control.hasActiveOutputSinks(nodeId), false)
  await env.cleanup(BACKGROUND_CONTEXT)
})

test('readOnlyGitHistory: detectRepo, initRepo, --follow history, revision validation, symlink escape, offline fail-fast', async (t) => {
  const base = useTempDir(t, 'helmx-readonly-git-')
  const [repoDir, nestedSubdir, outsideDir] = [path.join(base, 'vault'), path.join(base, 'vault', 'nested'), path.join(base, 'outside')]
  await mkdir(nestedSubdir, { recursive: true }); await mkdir(outsideDir, { recursive: true })
  await writeFile(path.join(outsideDir, 'outside.md'), 'outside', 'utf8')

  const fabric = createTestFabric(t)
  const git = fabric.execution.readOnlyGitHistory
  await rejectsHelmx(() => git.detectRepo('offline-node', '/vault'), 'node_offline', 409)

  const beforeInit = await git.detectRepo('local', repoDir)
  assert.deepEqual({ gitAvailable: beforeInit.gitAvailable, isOwnRepo: beforeInit.isOwnRepo, canInitGit: beforeInit.canInitGit }, { gitAvailable: true, isOwnRepo: false, canInitGit: true })
  await writeFile(path.join(repoDir, 'note.md'), 'v1\n', 'utf8')

  assert.equal((await git.initRepo('local', repoDir)).initialized, true)
  const afterInit = await git.detectRepo('local', repoDir)
  assert.deepEqual({ gitAvailable: afterInit.gitAvailable, isOwnRepo: afterInit.isOwnRepo, canInitGit: afterInit.canInitGit }, { gitAvailable: true, isOwnRepo: true, canInitGit: false })
  await rejectsHelmx(() => git.initRepo('local', repoDir), 'git_already_initialized', 409)

  const nestedInfo = await git.detectRepo('local', nestedSubdir)
  assert.equal(nestedInfo.isOwnRepo, false); assert.equal(nestedInfo.canInitGit, false)
  const snapshot = (subject: string) => {
    execFileSync('git', ['add', '-A'], { cwd: repoDir })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', subject], { cwd: repoDir })
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
  }
  const firstRev = snapshot('snapshot v1')
  await writeFile(path.join(repoDir, 'note.md'), 'v2 updated\n', 'utf8')
  const secondRev = snapshot('snapshot v2')

  const history = await git.listFileHistory('local', repoDir, 'note.md')
  assert.equal(history.gitAvailable, true)
  assert.deepEqual(history.entries.map((e) => [e.rev, e.subject]), [[secondRev, 'snapshot v2'], [firstRev, 'snapshot v1']])
  const rev1 = await git.readFileRevision('local', repoDir, 'note.md', firstRev)
  assert.deepEqual({ content: rev1.content, rev: rev1.rev, path: rev1.path }, { content: 'v1\n', rev: firstRev, path: 'note.md' })

  const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: repoDir })
  await fs.renameFile('note.md', 'renamed-note.md')
  snapshot('rename note')
  assert.ok((await git.listFileHistory('local', repoDir, 'renamed-note.md')).entries.length >= 3)
  assert.equal((await git.readFileRevision('local', repoDir, 'renamed-note.md', firstRev)).content, 'v1\n')
  await fs.renameFile('renamed-note.md', 'note.md')
  snapshot('restore note')

  for (const badRev of ['HEAD', 'main', 'abc123', 'ABCDEF1', '--help', '1234567..890abcd']) {
    await rejectsHelmx(() => git.readFileRevision('local', repoDir, 'note.md', badRev), 'validation_error', 400)
  }
  await assert.rejects(() => git.readFileRevision('local', repoDir, 'note.md', secondRev, { maxBytes: 4 }), (e: unknown) => e instanceof HelmxError && e.status === 413)

  await symlink(path.join(outsideDir, 'outside.md'), path.join(repoDir, 'escape.md'))
  await rejectsHelmx(() => git.listFileHistory('local', repoDir, 'escape.md'), 'path_escape', 403)
})

test('scanTree over real WS: capability gating, send/throw/envelope errors, 504 deadline, 499 abort, disconnect & CLOSING window', async (t) => {
  const unhandled = trackUnhandled(t)
  const hub = await startTestHub(t, 'node-ws', 'secret-ws')
  const { registry } = hub
  const connectScan = (envScanTree?: (input: unknown) => Promise<unknown>, capabilities: Record<string, unknown> = { upgrades: true, envScanTree: true }) =>
    connectRawBirpcNode(t, hub.wsUrl, { nodeId: 'node-ws', secret: 'secret-ws', capabilities: capabilities as never, ...(envScanTree ? { handlers: { envScanTree } } : {}) })

  const badCap = await connectScan(undefined, { upgrades: true, envScanTree: 'yes' })
  assert.equal(badCap.reg.ok, false); assert.equal(badCap.reg.reason, 'invalid capabilities'); badCap.close()

  let handlerCalled = 0
  const falseCap = await connectScan(async () => { handlerCalled += 1; return emptySnap }, { upgrades: true, envScanTree: false })
  assert.equal(falseCap.reg.ok, true)
  const framesBeforeFalse = falseCap.receivedFrames.length
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_capability_unsupported', 501, (e) => detailsOf(e)['capability'] === 'envScanTree' && detailsOf(e)['cause'] === undefined)
  assert.equal(handlerCalled, 0); assert.equal(falseCap.receivedFrames.length, framesBeforeFalse); falseCap.close()

  let nextHandler: (input: unknown) => Promise<unknown> = async () => ({ ok: true, value: { entries: [{ relPath: 'ok.md', size: 3, mtimeMs: 1 }], truncated: false } })
  const peer = await connectScan((input) => nextHandler(input))
  assert.equal(peer.reg.ok, true)

  const conn = registry.get('node-ws')!
  const origSend = conn.socket.send.bind(conn.socket)
  conn.socket.send = (() => { throw new Error('EAGAIN transient write failure') }) as typeof conn.socket.send
  try {
    await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_scan_tree_failed', 502, (e) => String(detailsOf(e)['cause']).includes('EAGAIN transient write failure'))
  } finally { conn.socket.send = origSend }
  assert.equal(conn.socket.readyState, WebSocket.OPEN)
  assert.deepEqual((await hub.fabric.execution.scanTree('node-ws', '/repo')).entries.map((e) => e.relPath), ['ok.md'])

  nextHandler = async () => { throw new Error('unexpected remote crash') }
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_scan_tree_failed', 502)

  nextHandler = async () => ({ ok: false, error: { code: 'not_supported', message: 'envScanTree disabled on daemon' } })
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_capability_unsupported', 501, (e) =>
    detailsOf(e)['nodeId'] === 'node-ws' && detailsOf(e)['capability'] === 'envScanTree' && detailsOf(e)['cause'] === 'envScanTree disabled on daemon')

  for (const [rpcCode, code, status] of [
    ['not_found', 'not_found', 404], ['not_directory', 'not_a_directory', 400],
    ['permission_denied', 'permission_denied', 403], ['invalid', 'validation_error', 400], ['aborted', 'aborted', 499],
  ] as const) {
    nextHandler = async () => ({ ok: false, error: { code: rpcCode, message: `business ${rpcCode}` } })
    await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), code, status)
  }
  for (const badEnv of [
    undefined, null, 'garbage', [1, 2], { ok: 'yes' }, { ok: false }, { ok: false, error: null },
    { ok: false, error: 'text' }, { ok: false, error: [] }, { ok: false, error: { code: 'not_supported' } },
    { ok: false, error: { code: 'not_supported', message: '   ' } }, { ok: false, error: { code: '', message: 'missing code' } },
  ]) {
    nextHandler = async () => badEnv
    await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_scan_tree_failed', 502)
  }

  const hangGate = deferred<unknown>()
  nextHandler = () => hangGate.promise
  await rejectsHelmx(() => scanNodeTree(liveScanDeps(hub.fabric, registry, 40), 'node-ws', '/repo'), 'timeout', 504, (e) => detailsOf(e)['nodeId'] === 'node-ws')
  hangGate.resolve(emptySnap)

  const [abortGate, abortStarted] = [deferred<unknown>(), deferred<void>()]
  nextHandler = () => { abortStarted.resolve(); return abortGate.promise }
  const ac = new AbortController()
  const abortedCall = hub.fabric.execution.scanTree('node-ws', '/repo', undefined, ac.signal)
  await abortStarted.promise; ac.abort()
  await rejectsHelmx(() => abortedCall, 'aborted', 499)
  abortGate.resolve(emptySnap)

  const [midCloseGate, midCloseStarted] = [deferred<unknown>(), deferred<void>()]
  nextHandler = () => { midCloseStarted.resolve(); return midCloseGate.promise }
  const inflightClose = hub.fabric.execution.scanTree('node-ws', '/repo')
  await midCloseStarted.promise; peer.ws.close(1000, 'mid-call close')
  await rejectsHelmx(() => inflightClose, 'node_offline', 409, (e) => detailsOf(e)['nodeId'] === 'node-ws')
  midCloseGate.resolve(emptySnap)

  const [dropGate, dropStarted] = [deferred<unknown>(), deferred<void>()]
  const dropPeer = await connectScan(() => { dropStarted.resolve(); return dropGate.promise })
  const inflightDrop = hub.fabric.execution.scanTree('node-ws', '/repo')
  await dropStarted.promise; dropPeer.ws.terminate()
  await rejectsHelmx(() => inflightDrop, 'node_offline', 409)
  dropGate.resolve(emptySnap)

  const closingPeer = await connectScan(async () => emptySnap)
  const closingConn = registry.get('node-ws')!
  const rawTcp = enterClosingWindow(closingPeer, closingConn, 'entering-closing-window')
  assert.ok(registry.get('node-ws') !== undefined)
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_offline', 409)
  const rawClosingCall = closingConn.rpc.envScanTree({ path: '/repo' })
  const scanClosingRace = scanNodeTree(mockScanDeps(() => closingConn.rpc), 'node-ws', '/repo')
  await assert.rejects(() => rawClosingCall, (e: unknown) => e instanceof NodeTransportClosedError && e.readyState === WebSocket.CLOSING)
  await rejectsHelmx(() => scanClosingRace, 'node_offline', 409)
  rawTcp.resume(); closingPeer.close()

  const lyingPeer = await connectScan(undefined)
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-ws', '/repo'), 'node_scan_tree_failed', 502)
  lyingPeer.close()

  for (const [rejection, code, status] of [
    [new Error('[birpc] function "envScanTree" not found'), 'node_scan_tree_failed', 502],
    [undefined, 'node_scan_tree_failed', 502],
    [new Error('[birpc] timeout on calling "envScanTree"'), 'timeout', 504],
  ] as const) {
    await rejectsHelmx(() => scanNodeTree(mockScanDeps(() => ({ envScanTree: async () => { throw rejection } })), 'node-a', '/repo'), code, status)
  }
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(unhandled, [])
})

test('ws-gateway: internal NodeTransportClosedError, closed inbound reply absorption, async ws.send callbacks, and CLOSING deadline/abort races', async (t) => {
  assert.equal(Object.prototype.hasOwnProperty.call(envfabricPublic, 'NodeTransportClosedError'), false)
  const unhandled = trackUnhandled(t)

  const [authGate, authStarted] = [deferred<boolean>(), deferred<void>()]
  const logs: string[] = []
  const reg = createTestRegistry(t, { authenticate: async () => { authStarted.resolve(); return authGate.promise }, heartbeatIntervalMs: 60_000, heartbeatTimeoutMs: 60_000 })
  const srv = await listenHttpServer(t)
  const gw = attachNodeWsGateway(srv.server, { registry: reg, log: (m) => logs.push(m) })
  t.onTestFinished(() => gw.close())

  for (const [frame, closeCode] of [['{', 1007], ['[]', 1007], ['界'.repeat(21_846), 1009]] as const) {
    const response = await sendWsFrame(`ws://127.0.0.1:${srv.port}/ws/node`, frame)
    assert.deepEqual(response, { frames: [], closeCode })
    assert.equal(gw.onlineCount, 0)
  }

  const sendReg = async (queryId: string, bodyId: string, reqId: string, onSent?: (ws: WebSocket) => Promise<void>) => {
    const ws = await openWs(`ws://127.0.0.1:${srv.port}/ws/node?nodeId=${queryId}`)
    const closed = new Promise<void>((r) => ws.once('close', () => r()))
    ws.send(JSON.stringify({ t: 'q', i: reqId, m: 'register', a: [{ nodeId: bodyId, token: `${bodyId}:secret`, hostname: 'box', platform: 'linux', capabilities: { upgrades: true, pipeProcess: true, envScanTree: true } }] }))
    if (onSent) await onSent(ws)
    await closed
  }
  await sendReg('node-closed-reply', 'node-closed-reply', 'req-closed-1', async (ws) => { await authStarted.promise; ws.terminate() })
  await new Promise((r) => setTimeout(r, 20)); authGate.resolve(true); await new Promise((r) => setTimeout(r, 30))
  assert.equal(logs.filter((l) => l.includes('node RPC transport error (register)')).length, 1)
  assert.equal(logs.filter((l) => l.includes('node RPC dispatch failed')).length, 0)

  await sendReg('node-expected', 'node-other', 'req-mismatch-1')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(logs.filter((l) => l.includes('node RPC dispatch failed')).length, 0)

  const hub = await startTestHub(t, 'node-async-io', 'secret-async-io')
  const { registry } = hub
  const connectAsync = (envScanTree: (input: unknown) => Promise<unknown>) =>
    connectRawBirpcNode(t, hub.wsUrl, { nodeId: 'node-async-io', secret: 'secret-async-io', capabilities: { upgrades: true, envScanTree: true }, handlers: { envScanTree } })

  let nextHandler: (input: unknown) => Promise<unknown> = async () => ({ ok: true, value: { entries: [{ relPath: 'alive.md', size: 5, mtimeMs: 1 }], truncated: false } })
  const peer = await connectAsync((i) => nextHandler(i))
  const conn = registry.get('node-async-io')!
  const originalSend = conn.socket.send.bind(conn.socket)

  for (const [label, scheduleCb] of [
    ['nextTick', (cb: SendCb) => process.nextTick(() => cb(new Error('EPIPE nextTick write failure')))],
    ['microtask', (cb: SendCb) => queueMicrotask(() => cb(new Error('EPIPE microtask write failure')))],
    ['timer', (cb: SendCb) => setTimeout(() => cb(new Error('EPIPE timer write failure')), 5)],
    ['sync-cb', (cb: SendCb) => cb(new Error('EPIPE sync-cb write failure'))],
  ] as const) {
    conn.socket.send = ((_d: unknown, a?: unknown, b?: unknown) => { const cb = sendCbOf(a, b); assert.equal(typeof cb, 'function'); scheduleCb(cb!) }) as typeof conn.socket.send
    try {
      await rejectsHelmx(() => scanNodeTree(liveScanDeps(hub.fabric, registry, 55), 'node-async-io', '/repo'), 'node_scan_tree_failed', 502, (e) => String(detailsOf(e)['cause']).includes(`EPIPE ${label} write failure`))
    } finally { conn.socket.send = originalSend }
    assert.equal(conn.socket.readyState, WebSocket.OPEN)
  }
  assert.deepEqual((await hub.fabric.execution.scanTree('node-async-io', '/repo')).entries.map((e) => e.relPath), ['alive.md'])

  // Concurrent isolation
  const secondGate = deferred<unknown>()
  nextHandler = async (input) => ((input as { path?: string }).path === '/repo-ok' ? secondGate.promise : emptySnap)
  let sendOrdinal = 0
  let firstWriteCb: SendCb | undefined
  conn.socket.send = ((data: unknown, a?: unknown, b?: unknown) => {
    sendOrdinal += 1; const cb = sendCbOf(a, b)
    if (sendOrdinal === 1) { firstWriteCb = cb; return }
    originalSend(data as never, cb as never)
  }) as typeof conn.socket.send
  const [cFail, cOk] = [scanNodeTree(liveScanDeps(hub.fabric, registry, 500), 'node-async-io', '/repo-fail'), scanNodeTree(liveScanDeps(hub.fabric, registry, 500), 'node-async-io', '/repo-ok')]
  conn.socket.send = originalSend
  firstWriteCb!(new Error('EPIPE concurrent call 1'))
  await rejectsHelmx(() => cFail, 'node_scan_tree_failed', 502, (e) => String(detailsOf(e)['cause']).includes('EPIPE concurrent call 1'))
  secondGate.resolve({ ok: true, value: { entries: [{ relPath: 'second-ok.md', size: 9, mtimeMs: 2 }], truncated: false } })
  assert.deepEqual((await cOk).entries.map((e) => e.relPath), ['second-ok.md'])

  // Same-turn reply/error ordering + late callbacks after reply / abort / close
  nextHandler = async () => ({ ok: true, value: { entries: [{ relPath: 'same-turn-reply.md', size: 4, mtimeMs: 3 }], truncated: false } })
  let capturedCb: SendCb | undefined
  const interceptSend = (forward: boolean) => {
    capturedCb = undefined
    conn.socket.send = ((data: unknown, a?: unknown, b?: unknown) => { capturedCb = sendCbOf(a, b); if (forward) originalSend(data as never) }) as typeof conn.socket.send
  }
  interceptSend(true)
  conn.socket.once('message', () => capturedCb?.(new Error('same-turn EPIPE after reply')))
  assert.deepEqual((await hub.fabric.execution.scanTree('node-async-io', '/repo-same-turn-reply')).entries.map((e) => e.relPath), ['same-turn-reply.md'])
  conn.socket.send = originalSend

  interceptSend(true)
  conn.socket.prependOnceListener('message', () => capturedCb?.(new Error('same-turn EPIPE before reply')))
  await rejectsHelmx(() => hub.fabric.execution.scanTree('node-async-io', '/repo-same-turn-write-first'), 'node_scan_tree_failed', 502, (e) => String(detailsOf(e)['cause']).includes('same-turn EPIPE before reply'))
  conn.socket.send = originalSend; assert.equal(conn.socket.readyState, WebSocket.OPEN)

  interceptSend(true)
  assert.deepEqual((await hub.fabric.execution.scanTree('node-async-io', '/repo-fast')).entries.map((e) => e.relPath), ['same-turn-reply.md'])
  conn.socket.send = originalSend; capturedCb!(new Error('late EPIPE after reply'))

  interceptSend(false)
  const ac = new AbortController()
  const abCall = scanNodeTree(liveScanDeps(hub.fabric, registry, 500), 'node-async-io', '/repo', undefined, ac.signal)
  ac.abort(); await rejectsHelmx(() => abCall, 'aborted', 499)
  conn.socket.send = originalSend; capturedCb!(new Error('late EPIPE after abort'))

  interceptSend(false)
  const closeCall = scanNodeTree(liveScanDeps(hub.fabric, registry, 500), 'node-async-io', '/repo')
  peer.ws.terminate(); await rejectsHelmx(() => closeCall, 'node_offline', 409)
  capturedCb!(new Error('late EPIPE after close'))
  await new Promise((r) => setTimeout(r, 20))

  // CLOSING races: send-cb -> 409, in-flight deadline -> 409, in-flight abort -> 499
  const closingCbPeer = await connectAsync(async () => emptySnap)
  const closingCbConn = registry.get('node-async-io')!
  let pendingClosingCb: SendCb | undefined
  closingCbConn.socket.send = ((_d: unknown, a?: unknown, b?: unknown) => { pendingClosingCb = sendCbOf(a, b) }) as typeof closingCbConn.socket.send
  const closingCbCall = scanNodeTree(liveScanDeps(hub.fabric, registry, 500), 'node-async-io', '/repo')
  const closingCbTcp = enterClosingWindow(closingCbPeer, closingCbConn, 'closing-during-write')
  pendingClosingCb!(new Error('EPIPE while closing'))
  await rejectsHelmx(() => closingCbCall, 'node_offline', 409)
  closingCbTcp.resume(); closingCbPeer.close()
  await new Promise((r) => setTimeout(r, 20))

  for (const mode of ['deadline', 'abort'] as const) {
    const [received, stalled] = [deferred<void>(), deferred<unknown>()]
    const p = await connectAsync(() => { received.resolve(); return stalled.promise })
    const c = registry.get('node-async-io')!
    const ctrl = new AbortController()
    const call = scanNodeTree(liveScanDeps(hub.fabric, registry, mode === 'deadline' ? 55 : 500), 'node-async-io', '/repo', undefined, mode === 'abort' ? ctrl.signal : undefined)
    await received.promise
    const tcp = enterClosingWindow(p, c, `inflight-${mode}`)
    if (mode === 'abort') ctrl.abort()
    await (mode === 'deadline'
      ? rejectsHelmx(() => call, 'node_offline', 409, (e) => detailsOf(e)['nodeId'] === 'node-async-io')
      : rejectsHelmx(() => call, 'aborted', 499))
    if (mode === 'deadline') { assert.equal(c.socket.readyState, WebSocket.CLOSING); assert.equal((c.rpc as { readonly $closed?: boolean }).$closed, false) }
    tcp.resume(); stalled.resolve(emptySnap); p.close()
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.deepEqual(unhandled, [])
})
