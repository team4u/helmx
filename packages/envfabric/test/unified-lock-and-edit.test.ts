import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'vitest'
import { fileRevision } from '@helmx/env-io'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { FileCasResult } from '@helmx/protocol'
import { FileError, err, ok, type BinaryReader, type Result } from '@earendil-works/pi-durable/env'
import { deferred, waitFor } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  createLocalExecutionEnv, createScopedNodeFs, createTargetLock, envWithFileMutationQueue, localWithFileMutationQueue,
} from '../src/index.js'
import { fileMutationQueueSize, onFileMutationEnqueue, testRegistryOf } from '../src/testing.js'
import { createTestFabric, detailsOf, makeRemoteMockEnv, registerFakeNode, rejectsHelmx, type MockFsEntry } from './helpers/envfabric-fixtures.js'

const enc = (s: string) => new TextEncoder().encode(s)

describe('unified file mutation & target lock', () => {
  test('local: two fabrics, localWithFileMutationQueue, withTargetLock, and ScopedNodeFs serialize on the same canonical file (including symlink alias)', async (t) => {
    const base = useTempDir(t, 'helmx-unified-lock-local-')
    const vault = path.join(base, 'vault')
    await mkdir(vault, { recursive: true })
    const [filePath, aliasPath] = [path.join(vault, 'shared.md'), path.join(vault, 'alias.md')]
    await writeFile(filePath, 'count=0\n', 'utf8')
    await symlink(filePath, aliasPath)

    const fabric = createTestFabric(t)
    const env = createTestFabric(t).execution.envForTarget({ nodeId: 'local', cwd: vault, conversationId: 1 })
    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: vault })
    const expectedKey = `node:local\u0000${await realpath(filePath)}`

    const observedKeys: string[] = []
    t.onTestFinished(onFileMutationEnqueue((ev) => { if (ev.key === expectedKey) observedKeys.push(ev.waiting ? 'wait' : 'enter') }))

    const events: string[] = []
    const [hold, enteredHold] = [deferred<void>(), deferred<void>()]
    const pQueue = envWithFileMutationQueue(env, filePath, async () => {
      events.push('envQueue:enter'); enteredHold.resolve(); await hold.promise
      await writeFile(filePath, `${await readFile(filePath, 'utf8')}from-env-queue\n`, 'utf8')
      events.push('envQueue:exit')
    }, BACKGROUND_CONTEXT)
    await enteredHold.promise

    const pEdit = fs.editText('alias.md', [{ oldText: 'count=0', newText: 'count=1' }]).then((r) => { events.push('scopedEdit:done'); return r })
    const pUpdate = fs.updateTextCas('shared.md', async ({ content }) => { events.push('scopedUpdate:enter'); return `${content}from-scoped-update\n` }).then((r) => { events.push('scopedUpdate:done'); return r })
    const pTarget = fabric.execution.withTargetLock({ nodeId: 'local', path: aliasPath }, async () => { events.push('targetLock:run') })
    const pLocal = localWithFileMutationQueue(filePath, async () => { events.push('localQueue:run') })

    await waitFor(() => observedKeys.filter(k => k === 'wait').length === 4, { message: 'all aliases waiting on the real file' })
    assert.deepEqual(events, ['envQueue:enter'])
    hold.resolve()
    const [, editRes, updateRes] = await Promise.all([pQueue, pEdit, pUpdate, pTarget, pLocal])
    assert.equal(editRes.changed, true); assert.equal(updateRes.changed, true)
    assert.deepEqual(events.slice(0, 2), ['envQueue:enter', 'envQueue:exit'])
    assert.equal(await readFile(filePath, 'utf8'), 'count=1\nfrom-env-queue\nfrom-scoped-update\n')
    assert.ok(observedKeys.includes('enter') && observedKeys.includes('wait'))
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('same remote node and path serialize within a fabric and mutate independently across fabrics', async t => {
    const nodeId = 'box', rootPath = '/vault', file = '/vault/doc.md'
    const target = { nodeId, path: file }
    async function open(initial: string) {
      const fabric = createTestFabric(t, { authenticate: () => true })
      let content = initial
      const resolve = async ({ path }: { path: string }) => ok(path)
      await registerFakeNode(testRegistryOf(fabric), nodeId, { rpc: {
        envAbsolutePath: resolve, envCanonicalPath: resolve,
        envFileInfo: async ({ path }: { path: string }) => ok({
          path, name: path.split('/').at(-1), kind: path === rootPath ? 'directory' : 'file', size: content.length, mtimeMs: 1,
        }),
        envWriteFile: async (input: { path: string; content: string }) => {
          assert.equal(input.path, file)
          content = input.content
          return ok(null)
        },
      } })
      const env = fabric.execution.envForTarget({ nodeId, cwd: rootPath, conversationId: 1 })
      return { execution: fabric.execution, env, read: () => content }
    }
    const [a, b] = await Promise.all([open('a'), open('b')])
    const entered = deferred(), release = deferred()
    const owner = envWithFileMutationQueue(a.env, file, async () => {
      entered.resolve()
      await release.promise
      return a.env.writeFile(file, 'A', BACKGROUND_CONTEXT)
    }, BACKGROUND_CONTEXT)
    await entered.promise
    const queued = deferred<boolean>()
    const off = onFileMutationEnqueue(event => {
      if (event.key.endsWith(`\u0000${file}`)) queued.resolve(event.waiting)
    })
    const write = b.execution.scopedFs({ nodeId, rootPath }).writeTextCas('doc.md', 'B')
    try {
      assert.equal(await Promise.race([queued.promise, write]), false, 'B must not queue behind A')
      await write
      assert.deepEqual([a.read(), b.read()], ['a', 'B'])
    } finally {
      off()
      release.resolve()
      await Promise.all([owner, write])
    }
    assert.deepEqual([a.read(), b.read()], ['A', 'B'])
    const resultA = await owner
    const resultB = await b.env.writeFile(file, 'B2', BACKGROUND_CONTEXT)
    assert.ok(resultA.ok && resultB.ok)
    assert.notEqual(resultA, resultB, 'remote writes must not share a mutable result object')
    assert.notEqual(a.env.id, b.env.id)
    await a.execution.withTargetLock(target, async () => {
      const fresh = a.execution.envFor(nodeId, '/')
      assert.equal(fresh.id, a.env.id)
      await assert.rejects(envWithFileMutationQueue(fresh, file, async () => {}, BACKGROUND_CONTEXT), { code: 'lock_reentrant' })
      await b.execution.withTargetLock(target, async () => {
        await assert.rejects(envWithFileMutationQueue(b.env, file, async () => {}, BACKGROUND_CONTEXT), { code: 'lock_reentrant' })
      })
    })
    assert.equal(fileMutationQueueSize(), 0)
  })

  test.for([
    { nodeId: 'win-lock-node', shape: 'win32', platform: 'win32', rootPath: 'D:\\Docs', name: 'note.md', file: 'D:\\Docs\\Note.md', initial: 'base\n' },
    { nodeId: 'posix-lock-node', shape: 'posix', platform: 'linux', rootPath: '/vault', name: 'doc.md', file: '/vault/doc.md', initial: 'hello\n' },
  ] as const)('remote $shape queue and scoped mutations serialize on the same normalized key', async (scenario, t) => {
    const { nodeId, shape, platform, rootPath, name, file, initial } = scenario
    const env = makeRemoteMockEnv(nodeId, shape, new Map<string, MockFsEntry>([
      [rootPath.toLowerCase(), { kind: 'directory', canonical: rootPath }],
      [file.toLowerCase(), { kind: 'file', bytes: enc(initial), canonical: file }],
    ]))
    const nodePlatformOf = () => platform
    const lock = createTargetLock({ nodePlatformOf })
    const fs = createScopedNodeFs({
      isOnline: () => true, nodePlatformOf, envFor: () => env, withTargetLock: lock,
      scanTree: async () => ({ entries: [], truncated: false }),
    }, { nodeId, rootPath })
    const order: string[] = []
    const gate = deferred(), entered = deferred()
    const queue = (fn: () => Promise<void>) => envWithFileMutationQueue(env, file, fn, BACKGROUND_CONTEXT)
    const key = `remote:${nodeId}\u0000${file.toLowerCase()}`
    let waiting = 0
    t.onTestFinished(onFileMutationEnqueue(ev => { if (ev.waiting && ev.key === key) waiting++ }))
    const windows = shape === 'win32'
    const owner = windows ? 'envQueue' : 'scoped'
    const hold = async () => {
      order.push(`${owner}:enter`)
      entered.resolve()
      await gate.promise
      if (windows) await env.writeFile(file, 'base\nstep1\n', BACKGROUND_CONTEXT)
      order.push(`${owner}:exit`)
    }
    const first = windows ? queue(hold) : fs.updateTextCas(name, async ({ content }) => { await hold(); return `${content}a\n` })
    await entered.promise
    const second = windows
      ? fs.updateTextCas(name, ({ content }) => { order.push('scopedUpdate:run'); return `${content}step2\n` })
      : queue(async () => { order.push('envQueue:run') })
    await waitFor(() => waiting === 1, { message: key })
    const alias = windows && lock({ nodeId, path: '/mnt/d/Docs/NOTE.MD' }, async () => { order.push('wslAlias:run') })
    if (windows) await waitFor(() => waiting === 2, { message: 'WSL alias queued' })
    assert.deepEqual(order, [`${owner}:enter`])
    gate.resolve()
    const [scoped, queued] = await Promise.all([first, second, alias])
    assert.equal((queued ?? scoped)?.content, windows ? 'base\nstep1\nstep2\n' : 'hello\na\n')
    assert.deepEqual(order, windows ? ['envQueue:enter', 'envQueue:exit', 'scopedUpdate:run', 'wslAlias:run'] : ['scoped:enter', 'scoped:exit', 'envQueue:run'])
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('cross-entrypoint reentrancy rejects 409 lock_reentrant; different files in same root run concurrently', async (t) => {
    const dir = useTempDir(t, 'helmx-unified-reentrant-')
    const fileA = path.join(dir, 'a.md')
    await writeFile(fileA, 'alpha\n', 'utf8')
    await writeFile(path.join(dir, 'b.md'), 'beta\n', 'utf8')

    const fabric = createTestFabric(t)
    const env = createLocalExecutionEnv({ cwd: dir })
    t.onTestFinished(() => env.cleanup(BACKGROUND_CONTEXT))
    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })

    await rejectsHelmx(() => envWithFileMutationQueue(env, fileA, async () => { await fs.editText('a.md', [{ oldText: 'alpha', newText: 'x' }]) }, BACKGROUND_CONTEXT), 'lock_reentrant', 409)
    await rejectsHelmx(
      () => fabric.execution.withTargetLock({ nodeId: 'local', path: fileA }, async () => { await envWithFileMutationQueue(env, fileA, async () => 'nope', BACKGROUND_CONTEXT) }),
      'lock_reentrant', 409, (e) => e.message.includes('file_mutation_queue_reentrant'),
    )

    const [enteredA, releaseA] = [deferred<void>(), deferred<void>()]
    const taskA = fs.updateTextCas('a.md', async ({ content }) => { enteredA.resolve(); await releaseA.promise; return `${content}updated-a\n` })
    await enteredA.promise
    assert.equal((await fs.editText('b.md', [{ oldText: 'beta', newText: 'BETA' }])).content, 'BETA\n')
    releaseA.resolve()
    assert.equal((await taskA).content, 'alpha\nupdated-a\n')
    assert.equal(fileMutationQueueSize(), 0)
  })
})

describe('ScopedNodeFs.editText and ScopedNodeFs.updateTextCas', () => {
  test('BOM/CRLF, CAS conflict, error codes, exact-only diagnostics, redact/transformContent, maxBytes, strict UTF-8, symlink escape', async (t) => {
    const base = useTempDir(t, 'helmx-scoped-edit-')
    const [vault, outside] = [path.join(base, 'vault'), path.join(base, 'outside')]
    await mkdir(vault, { recursive: true }); await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'secret.md'), 'outside\n', 'utf8')

    const fs = createTestFabric(t).execution.scopedFs({ nodeId: 'local', rootPath: vault })
    await fs.createExclusive('notes/doc.md', '\uFEFFline1\r\n“smart”\r\nline3\r\n', { mkdirParents: true })
    const initial = await fs.readText('notes/doc.md')

    await rejectsHelmx(() => fs.editText('notes/doc.md', [{ oldText: 'line1', newText: 'L1' }], { expectedSha256: '0'.repeat(64) }), 'conflict', 409, (e) => detailsOf(e)['actualSha256'] === initial.sha256)
    await rejectsHelmx(
      () => fs.editText('notes/doc.md', [{ oldText: '"smart"', newText: '"plain"' }]),
      'edit_not_found', 400,
      (e) => detailsOf(e)['path'] === 'notes/doc.md' && detailsOf(e)['editIndex'] === 0 && e.message.includes('notes/doc.md') && !e.message.includes(vault),
    )

    // Normalization is diagnostic only: the smart-quote miss is reported with retryable real text, never written through.
    await rejectsHelmx(
      () => fs.editText('notes/doc.md', [{ oldText: 'line1', newText: 'LINE1' }, { oldText: '"smart"', newText: '"plain"' }], { expectedSha256: initial.sha256 }),
      'edit_not_found', 400,
      (e) => detailsOf(e)['editIndex'] === 1 && (detailsOf(e)['closestMatch'] as { normalizedMatch: boolean }).normalizedMatch === true && e.message.includes('Retry with oldText copied exactly from the file'),
    )
    assert.equal((await fs.readText('notes/doc.md')).sha256, initial.sha256)
    const exactRes = await fs.editText('notes/doc.md', [{ oldText: 'line1', newText: 'LINE1' }, { oldText: '“smart”', newText: '"plain"' }], { expectedSha256: initial.sha256 })
    assert.equal(exactRes.changed, true); assert.equal(exactRes.totalReplacements, 2)
    assert.equal(exactRes.content, '\uFEFFLINE1\r\n"plain"\r\nline3\r\n')
    assert.equal(await readFile(path.join(vault, 'notes/doc.md'), 'utf8'), '\uFEFFLINE1\r\n"plain"\r\nline3\r\n')

    const noopRes = await fs.editText('notes/doc.md', [{ oldText: 'LINE1', newText: 'LINE1' }])
    assert.equal(noopRes.changed, false); assert.equal(noopRes.sha256, exactRes.sha256)

    const secret = 'tok-scoped-secret-42'
    const redact = (s: string) => s.replaceAll(secret, '[REDACTED]')
    await fs.createExclusive('notes/dup.md', `head\n${secret} dup\nmid\n${secret} dup\n`, { mkdirParents: true })
    await rejectsHelmx(
      () => fs.editText('notes/dup.md', [{ oldText: `${secret} dup`, newText: 'once' }], { redact }),
      'edit_ambiguous', 409,
      (e) => detailsOf(e)['matchCount'] === 2 && (detailsOf(e)['lines'] as number[]).join(',') === '2,4' && !e.message.includes(secret) && !e.message.includes(vault),
    )

    await fs.createExclusive('notes/overlap.md', 'alpha beta gamma\n')
    await rejectsHelmx(
      () => fs.editText('notes/overlap.md', [{ oldText: 'alpha beta', newText: 'A' }, { oldText: 'beta gamma', newText: 'B' }]),
      'edit_overlap', 409, (e) => detailsOf(e)['editIndex'] === 0 && detailsOf(e)['conflictingEditIndex'] === 1,
    )

    await fs.createExclusive('notes/ident.md', 'Context and createContext\n')
    await rejectsHelmx(
      () => fs.editText('notes/ident.md', [{ oldText: 'Context', newText: 'Ctx', replaceAll: true }]),
      'edit_embedded_match', 409, (e) => detailsOf(e)['surroundingToken'] === 'createContext',
    )

    const transformed = await fs.editText('notes/ident.md', [{ oldText: 'Context', newText: secret, replaceAll: true, allowEmbeddedMatch: true }], { redact, transformContent: redact })
    assert.equal(transformed.content, '[REDACTED] and create[REDACTED]\n')
    assert.equal(await readFile(path.join(vault, 'notes/ident.md'), 'utf8'), '[REDACTED] and create[REDACTED]\n')
    await rejectsHelmx(() => fs.editText('notes/overlap.md', [{ oldText: 'alpha', newText: 'x'.repeat(100) }], { maxBytes: 32 }), 'payload_too_large', 413)

    const curOverlap = await fs.readText('notes/overlap.md')
    await rejectsHelmx(() => fs.updateTextCas('notes/overlap.md', ({ content }) => `${content}x`, { expectedSha256: 'f'.repeat(64) }), 'conflict', 409)
    assert.equal((await fs.updateTextCas('notes/overlap.md', ({ content }) => content, { expectedSha256: curOverlap.sha256 })).changed, false)
    await rejectsHelmx(() => fs.updateTextCas('notes/overlap.md', () => 'z'.repeat(64), { maxBytes: 32 }), 'payload_too_large', 413)

    const badBytes = Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0a])
    await writeFile(path.join(vault, 'corrupt.bin'), badBytes)
    await rejectsHelmx(() => fs.editText('corrupt.bin', [{ oldText: 'hi', newText: 'bye' }]), 'invalid_utf8', 400)
    await rejectsHelmx(() => fs.updateTextCas('corrupt.bin', ({ content }) => content), 'invalid_utf8', 400)
    assert.deepEqual(await readFile(path.join(vault, 'corrupt.bin')), badBytes)

    await symlink(path.join(outside, 'secret.md'), path.join(vault, 'escape.md'))
    await symlink(path.join(vault, 'missing-target.md'), path.join(vault, 'dangling.md'))
    for (const op of [
      () => fs.editText('escape.md', [{ oldText: 'outside', newText: 'hacked' }]),
      () => fs.editText('dangling.md', [{ oldText: 'a', newText: 'b' }]),
      () => fs.updateTextCas('escape.md', ({ content }) => content),
      () => fs.updateTextCas('dangling.md', ({ content }) => content),
    ]) await rejectsHelmx(op, 'path_escape', 403)
    assert.equal(await readFile(path.join(outside, 'secret.md'), 'utf8'), 'outside\n')
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('in-lock offline recheck, writeTextCas host conflicts, editText transformContent guards, renameDir pre-lock check, and binary stream budget/abort', async (t) => {
    const dir = useTempDir(t, 'helmx-scoped-edge-guards-')
    const fabric = createTestFabric(t)
    const localFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
    await localFs.createExclusive('a.md', 'hello world\n')

    let transformCalled = false
    await rejectsHelmx(
      () => localFs.editText('a.md', [{ oldText: 'world', newText: 'x'.repeat(64) }], { maxBytes: 24, transformContent: (n) => { transformCalled = true; return n } }),
      'payload_too_large', 413,
    )
    assert.equal(transformCalled, false)
    await rejectsHelmx(
      () => localFs.editText('a.md', [{ oldText: 'world', newText: 'ok' }], { transformContent: (() => Promise.resolve('async-nope')) as unknown as (c: string) => string }),
      'validation_error', 400, (e) => e.message === 'transformContent must return a string',
    )
    await rejectsHelmx(() => localFs.createExclusive('big.txt', '123456789', { maxBytes: 4 }), 'payload_too_large', 413, (e) => e.message.includes("content for 'big.txt'"))
    await rejectsHelmx(() => localFs.writeBinary('big.bin', new Uint8Array([1, 2, 3, 4, 5]), { maxBytes: 4 }), 'payload_too_large', 413, (e) => e.message.includes("binary payload for 'big.bin'"))

    const snapshot = await localFs.readText('a.md', { requireExactUtf8: true })
    const revision = fileRevision(localFs.nodeId, snapshot.canonicalPath, snapshot.content)
    await rejectsHelmx(() => localFs.updateTextCas('a.md', async () => {
      await writeFile(path.join(dir, 'a.md'), 'outside writer\n')
      return 'scoped writer\n'
    }, { revision }), 'revision_conflict', 409, (e) => detailsOf(e)['numberedContent'] === '1 | outside writer')
    assert.equal(await readFile(path.join(dir, 'a.md'), 'utf8'), 'outside writer\n')

    await localFs.createDir('parent/child', { recursive: true })
    await fabric.execution.withTargetLock({ nodeId: 'local', path: await localFs.canonicalRoot() }, async () => {
      await rejectsHelmx(() => localFs.renameDir('parent', 'parent/child/nested'), 'validation_error', 400)
    })

    let online = true, writeCount = 0, readerClosedCount = 0, disappearOnRead = false
    const baseEnv = makeRemoteMockEnv('edge-node', 'posix', new Map<string, MockFsEntry>([
      ['/vault', { kind: 'directory', canonical: '/vault' }],
      ['/vault/doc.md', { kind: 'file', bytes: enc('v1'), canonical: '/vault/doc.md' }],
      ['/vault/grow.bin', { kind: 'file', bytes: new Uint8Array(6000).fill(0x41), canonical: '/vault/grow.bin' }],
    ]))
    const guardedEnv = {
      ...baseEnv,
      writeFileCas: async (p: string, content: string, expectedSha256: string, ctx: Context): Promise<Result<FileCasResult, FileError>> => {
        const current = await baseEnv.readTextFile(p, ctx)
        const actualSha256 = current.ok && !disappearOnRead ? createHash('sha256').update(current.value).digest('hex') : null
        if (actualSha256 !== expectedSha256) return ok({ written: false, actualSha256 })
        writeCount += 1
        const written = await baseEnv.writeFile(p, content, ctx)
        return written.ok ? ok({ written: true }) : written
      },
      openBinaryReader: async (p: string): Promise<Result<BinaryReader, FileError>> => ok({
        info: async () => ok({ name: 'grow.bin', path: p, kind: 'file', size: 6000, mtimeMs: 12345 }),
        read: async (offset) => ok(new Uint8Array(4096).fill(offset === 0 ? 0x41 : 0x42)),
        scanLines: async () => err(new FileError('not_supported', 'not supported', p)),
        close: async () => { readerClosedCount += 1 },
      }),
    }
    const withTargetLock = createTargetLock({ nodePlatformOf: () => 'linux' })
    const remoteFs = createScopedNodeFs(
      { isOnline: () => online, nodePlatformOf: () => 'linux', envFor: () => guardedEnv, scanTree: async () => ({ entries: [], truncated: false }), withTargetLock },
      { nodeId: 'edge-node', rootPath: '/vault' },
    )

    const docSnap = await remoteFs.readText('doc.md')
    await rejectsHelmx(() => remoteFs.writeTextCas('missing.md', 'x', { expectedSha256: docSnap.sha256 }), 'conflict', 409, (e) => detailsOf(e)['actualSha256'] === null && e.message.includes('does not exist'))
    disappearOnRead = true
    await rejectsHelmx(() => remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: docSnap.sha256 }), 'conflict', 409, (e) => detailsOf(e)['actualSha256'] === null && e.message.includes('file disappeared before write'))
    disappearOnRead = false
    await rejectsHelmx(() => remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: '0'.repeat(64) }), 'conflict', 409, (e) => detailsOf(e)['actualSha256'] === docSnap.sha256)
    assert.equal((await remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: docSnap.sha256 })).size, 2)
    assert.equal(writeCount, 1)

    const [gate, entered, queued] = [deferred<void>(), deferred<void>(), deferred<void>()]
    const holder = withTargetLock({ nodeId: 'edge-node', path: '/vault/doc.md' }, async () => { entered.resolve(); await gate.promise })
    await entered.promise
    const offQueue = onFileMutationEnqueue((ev) => { if (ev.waiting && ev.key === 'remote:edge-node\u0000/vault/doc.md') queued.resolve() })
    const waiter = remoteFs.writeTextCas('doc.md', 'v3')
    await queued.promise; offQueue()
    online = false; gate.resolve(); await holder
    await rejectsHelmx(() => waiter, 'node_offline', 409)
    assert.equal(writeCount, 1); online = true

    const overReader = (await remoteFs.openBinaryStream('grow.bin', { chunkBytes: 4096, maxBytes: 6000 })).stream.getReader()
    const first = await overReader.read()
    assert.equal(first.done, false); assert.equal(first.value?.byteLength, 4096)
    await rejectsHelmx(() => overReader.read(), 'payload_too_large', 413)
    assert.equal(readerClosedCount, 1)

    const ac = new AbortController()
    const abortReader = (await remoteFs.openBinaryStream('grow.bin', { chunkBytes: 4096, signal: ac.signal })).stream.getReader()
    await abortReader.read(); ac.abort()
    await rejectsHelmx(() => abortReader.read(), 'aborted', 499)
    assert.equal(readerClosedCount, 2)
    assert.equal(fileMutationQueueSize(), 0)
  })
})
