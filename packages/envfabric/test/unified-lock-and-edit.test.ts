/**
 * Unit tests for unified file-mutation / target locking and `ScopedNodeFs.updateTextCas` / `editText`:
 * - Cross-lock serialization across `envWithFileMutationQueue`, `localWithFileMutationQueue`,
 *   `withTargetLock`, and `ScopedNodeFs` (`writeTextCas` / `updateTextCas` / `editText`) on both
 *   local FS (including symlink aliases) and remote POSIX/Windows (`D:\Docs\Note.md`) targets;
 * - Cross-entrypoint non-reentrancy detection (`lock_reentrant` / `file_mutation_queue_reentrant`);
 * - Single-file lock parallelism (two different files in the same scoped root edit concurrently);
 * - `ScopedNodeFs.editText` & `updateTextCas`: BOM/CRLF preservation, CAS conflict (409),
 *   `edit_not_found` (400), `edit_ambiguous` (409 + `lines`), `edit_overlap` (409),
 *   `edit_embedded_match` (409), `fuzzy: false` vs `true`, `redact` & `transformContent`,
 *   `maxBytes` (413), strict UTF-8 rejection (`400 invalid_utf8`), symlink escape (`403 path_escape`),
 *   no-op skip (`changed: false`), and 0ms offline fail-fast (`409 node_offline`).
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { FileError, err, ok, type BinaryReader, type ExecutionEnv, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { HelmxError } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  createEnvFabric,
  createLocalExecutionEnv,
  createScopedNodeFs,
  createTargetLock,
  envWithFileMutationQueue,
  localWithFileMutationQueue,
} from '../src/index.js'
import { fileMutationQueueSize, onFileMutationEnqueue } from '../src/testing.js'

function makeRemoteMockEnv(
  nodeId: string,
  shape: 'posix' | 'win32',
  files: Map<string, { kind: 'file' | 'directory' | 'symlink'; bytes?: Uint8Array; canonical?: string }>,
): ExecutionEnv {
  const normKey = (p: string): string =>
    shape === 'win32'
      ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
      : p === '/'
        ? '/'
        : p.replace(/\/+$/, '')

  const mock: Partial<ExecutionEnv> = {
    id: `remote:${nodeId}`,
    absolutePath: async (p) => ok(p),
    joinPath: async (parts) => {
      if (shape === 'win32') {
        const joined = parts.join('\\').replace(/\//g, '\\')
        const segs: string[] = []
        const driveMatch = /^[A-Za-z]:/.exec(joined)
        const prefix = driveMatch ? driveMatch[0]! : ''
        const rest = prefix ? joined.slice(prefix.length) : joined
        for (const seg of rest.split('\\')) {
          if (seg === '' || seg === '.') continue
          if (seg === '..') segs.pop()
          else segs.push(seg)
        }
        return ok(`${prefix}\\${segs.join('\\')}`)
      }
      const segs: string[] = []
      for (const seg of parts.join('/').split('/')) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') segs.pop()
        else segs.push(seg)
      }
      return ok(`/${segs.join('/')}`)
    },
    canonicalPath: async (p) => {
      const entry = files.get(normKey(p))
      if (!entry) return err(new FileError('not_found', 'not found', p))
      return ok(entry.canonical ?? p)
    },
    fileInfo: async (p): Promise<Result<FileInfo, FileError>> => {
      const entry = files.get(normKey(p))
      if (!entry) return err(new FileError('not_found', 'not found', p))
      const sep = shape === 'win32' ? '\\' : '/'
      return ok({
        name: p.split(sep).pop() ?? p,
        path: p,
        kind: entry.kind,
        size: entry.bytes?.byteLength ?? 0,
        mtimeMs: 12345,
      })
    },
    readBinaryFile: async (p) => {
      const entry = files.get(normKey(p))
      if (!entry || entry.kind !== 'file' || !entry.bytes) return err(new FileError('not_found', 'not found', p))
      return ok(new Uint8Array(entry.bytes))
    },
    readTextFile: async (p) => {
      const entry = files.get(normKey(p))
      if (!entry || entry.kind !== 'file' || !entry.bytes) return err(new FileError('not_found', 'not found', p))
      return ok(new TextDecoder().decode(entry.bytes))
    },
    writeFile: async (p, content) => {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
      files.set(normKey(p), { kind: 'file', bytes, canonical: p })
      return ok(undefined)
    },
  }
  return mock as ExecutionEnv
}

describe('unified file mutation & target lock', () => {
  test('local: envWithFileMutationQueue, localWithFileMutationQueue, withTargetLock, and ScopedNodeFs strictly serialize on the same canonical file (including symlink alias)', async (t) => {
    const base = useTempDir(t, 'helmx-unified-lock-local-')
    const vault = path.join(base, 'vault')
    await mkdir(vault, { recursive: true })
    const filePath = path.join(vault, 'shared.md')
    const aliasPath = path.join(vault, 'alias.md')
    await writeFile(filePath, 'count=0\n', 'utf8')
    await symlink(filePath, aliasPath)

    const fabric = createEnvFabric({})
    t.onTestFinished(async () => {
      await fabric.dispose()
    })

    const env = createLocalExecutionEnv({ cwd: vault })
    t.onTestFinished(async () => {
      await env.cleanup(BACKGROUND_CONTEXT)
    })

    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: vault })
    const canonFile = await realpath(filePath)
    const expectedKey = `node:local\u0000${canonFile}`

    const observedKeys: string[] = []
    const off = onFileMutationEnqueue((ev) => {
      if (ev.key === expectedKey) observedKeys.push(ev.waiting ? 'wait' : 'enter')
    })
    t.onTestFinished(off)

    const events: string[] = []
    const hold = deferred<void>()
    const enteredHold = deferred<void>()

    // 1. Hold via envWithFileMutationQueue (kernel edit/write tool path)
    const pQueue = envWithFileMutationQueue(
      env,
      filePath,
      async () => {
        events.push('envQueue:enter')
        enteredHold.resolve()
        await hold.promise
        const cur = await readFile(filePath, 'utf8')
        await writeFile(filePath, `${cur}from-env-queue\n`, 'utf8')
        events.push('envQueue:exit')
      },
      BACKGROUND_CONTEXT,
    )
    await enteredHold.promise

    // 2. Concurrent ScopedNodeFs.editText via symlink alias MUST wait behind envWithFileMutationQueue!
    const pEdit = fs.editText('alias.md', [{ oldText: 'count=0', newText: 'count=1' }]).then((res) => {
      events.push('scopedEdit:done')
      return res
    })

    // 3. Concurrent ScopedNodeFs.updateTextCas MUST also wait in the exact same queue!
    const pUpdate = fs
      .updateTextCas('shared.md', async ({ content }) => {
        events.push('scopedUpdate:enter')
        return `${content}from-scoped-update\n`
      })
      .then((res) => {
        events.push('scopedUpdate:done')
        return res
      })

    // 4. Concurrent withTargetLock & localWithFileMutationQueue MUST also wait!
    const pTarget = fabric.execution.withTargetLock({ nodeId: 'local', path: aliasPath }, async () => {
      events.push('targetLock:run')
    })
    const pLocal = localWithFileMutationQueue(filePath, async () => {
      events.push('localQueue:run')
    })

    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(events, ['envQueue:enter'], 'all other entrypoints must stay blocked while envWithFileMutationQueue holds lock')

    hold.resolve()
    const [, editRes, updateRes] = await Promise.all([pQueue, pEdit, pUpdate, pTarget, pLocal])
    assert.equal(editRes.changed, true)
    assert.equal(updateRes.changed, true)
    assert.equal(events[0], 'envQueue:enter')
    assert.equal(events[1], 'envQueue:exit')
    const finalText = await readFile(filePath, 'utf8')
    assert.equal(finalText, 'count=1\nfrom-env-queue\nfrom-scoped-update\n')
    assert.ok(observedKeys.includes('enter') && observedKeys.includes('wait'))
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('remote win32 & posix: envWithFileMutationQueue and ScopedNodeFs / withTargetLock serialize on the exact same normalized key', async () => {
    // 1. Remote Windows target: D:\Docs\Note.md vs d:/docs/note.md vs /mnt/d/Docs/note.md
    const winFiles = new Map<string, { kind: 'file' | 'directory' | 'symlink'; bytes?: Uint8Array; canonical?: string }>([
      ['d:\\docs', { kind: 'directory', canonical: 'D:\\Docs' }],
      ['d:\\docs\\note.md', { kind: 'file', bytes: new TextEncoder().encode('base\n'), canonical: 'D:\\Docs\\Note.md' }],
    ])
    const winEnv = makeRemoteMockEnv('win-lock-node', 'win32', winFiles)
    const withTargetLock = createTargetLock({ nodePlatformOf: () => 'win32' })
    const winFs = createScopedNodeFs(
      {
        isOnline: () => true,
        nodePlatformOf: () => 'win32',
        envFor: () => winEnv,
        scanTree: async () => ({ entries: [], truncated: false }),
        withTargetLock,
      },
      { nodeId: 'win-lock-node', rootPath: 'D:\\Docs' },
    )

    const winOrder: string[] = []
    const winGate = deferred<void>()
    const winEntered = deferred<void>()

    const w1 = envWithFileMutationQueue(
      winEnv,
      'D:\\Docs\\Note.md',
      async () => {
        winOrder.push('envQueue:enter')
        winEntered.resolve()
        await winGate.promise
        await winEnv.writeFile('D:\\Docs\\Note.md', 'base\nstep1\n', BACKGROUND_CONTEXT)
        winOrder.push('envQueue:exit')
      },
      BACKGROUND_CONTEXT,
    )
    await winEntered.promise

    const w2Queued = deferred<void>()
    const offWin = onFileMutationEnqueue((ev) => {
      if (ev.waiting && ev.key === 'remote:win-lock-node\u0000d:\\docs\\note.md') {
        w2Queued.resolve()
      }
    })
    const w2 = winFs.updateTextCas('note.md', ({ content }) => {
      winOrder.push('scopedUpdate:run')
      return `${content}step2\n`
    })
    await w2Queued.promise
    offWin()
    const w3 = withTargetLock({ nodeId: 'win-lock-node', path: '/mnt/d/Docs/NOTE.MD' }, async () => {
      winOrder.push('wslAlias:run')
    })

    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(winOrder, ['envQueue:enter'])
    winGate.resolve()
    const [, w2Res] = await Promise.all([w1, w2, w3])
    assert.equal(w2Res.content, 'base\nstep1\nstep2\n')
    assert.deepEqual(winOrder, ['envQueue:enter', 'envQueue:exit', 'scopedUpdate:run', 'wslAlias:run'])
    assert.equal(fileMutationQueueSize(), 0)

    // 2. Remote POSIX target
    const posixFiles = new Map<string, { kind: 'file' | 'directory' | 'symlink'; bytes?: Uint8Array; canonical?: string }>([
      ['/vault', { kind: 'directory', canonical: '/vault' }],
      ['/vault/doc.md', { kind: 'file', bytes: new TextEncoder().encode('hello\n'), canonical: '/vault/doc.md' }],
    ])
    const posixEnv = makeRemoteMockEnv('posix-lock-node', 'posix', posixFiles)
    const posixLock = createTargetLock({ nodePlatformOf: () => 'linux' })
    const posixFs = createScopedNodeFs(
      {
        isOnline: () => true,
        nodePlatformOf: () => 'linux',
        envFor: () => posixEnv,
        scanTree: async () => ({ entries: [], truncated: false }),
        withTargetLock: posixLock,
      },
      { nodeId: 'posix-lock-node', rootPath: '/vault' },
    )

    const pOrder: string[] = []
    const pGate = deferred<void>()
    const pEntered = deferred<void>()
    const p1 = posixFs.updateTextCas('doc.md', async ({ content }) => {
      pOrder.push('scoped:enter')
      pEntered.resolve()
      await pGate.promise
      pOrder.push('scoped:exit')
      return `${content}a\n`
    })
    await pEntered.promise
    const p2 = envWithFileMutationQueue(
      posixEnv,
      '/vault/doc.md',
      async () => {
        pOrder.push('envQueue:run')
      },
      BACKGROUND_CONTEXT,
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(pOrder, ['scoped:enter'])
    pGate.resolve()
    await Promise.all([p1, p2])
    assert.deepEqual(pOrder, ['scoped:enter', 'scoped:exit', 'envQueue:run'])
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('cross-entrypoint reentrancy is detected immediately instead of deadlocking', async (t) => {
    const dir = useTempDir(t, 'helmx-unified-reentrant-')
    const file = path.join(dir, 'reentrant.md')
    await writeFile(file, 'hello\n', 'utf8')

    const fabric = createEnvFabric({})
    t.onTestFinished(async () => {
      await fabric.dispose()
    })
    const env = createLocalExecutionEnv({ cwd: dir })
    t.onTestFinished(async () => {
      await env.cleanup(BACKGROUND_CONTEXT)
    })
    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })

    // 1. envWithFileMutationQueue -> ScopedNodeFs.editText on same file -> 409 lock_reentrant
    await assert.rejects(
      () =>
        envWithFileMutationQueue(
          env,
          file,
          async () => {
            await fs.editText('reentrant.md', [{ oldText: 'hello', newText: 'world' }])
          },
          BACKGROUND_CONTEXT,
        ),
      (e: unknown) => e instanceof HelmxError && e.code === 'lock_reentrant' && e.status === 409,
    )

    // 2. withTargetLock -> envWithFileMutationQueue on same file -> 409 lock_reentrant (with file_mutation_queue_reentrant message)
    await assert.rejects(
      () =>
        fabric.execution.withTargetLock({ nodeId: 'local', path: file }, async () => {
          await envWithFileMutationQueue(env, file, async () => 'nope', BACKGROUND_CONTEXT)
        }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'lock_reentrant' &&
        e.status === 409 &&
        e.message.includes('file_mutation_queue_reentrant'),
    )
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('ScopedNodeFs.updateTextCas / editText use single-file lock (different files in the same root run concurrently)', async (t) => {
    const dir = useTempDir(t, 'helmx-single-file-lock-')
    await writeFile(path.join(dir, 'a.md'), 'alpha\n', 'utf8')
    await writeFile(path.join(dir, 'b.md'), 'beta\n', 'utf8')

    const fabric = createEnvFabric({})
    t.onTestFinished(async () => {
      await fabric.dispose()
    })
    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })

    const enteredA = deferred<void>()
    const releaseA = deferred<void>()
    let bCompletedWhileAHold = false

    const taskA = fs.updateTextCas('a.md', async ({ content }) => {
      enteredA.resolve()
      await releaseA.promise
      return `${content}updated-a\n`
    })
    await enteredA.promise

    const resB = await fs.editText('b.md', [{ oldText: 'beta', newText: 'BETA' }])
    bCompletedWhileAHold = true
    assert.equal(resB.content, 'BETA\n')

    releaseA.resolve()
    const resA = await taskA
    assert.equal(bCompletedWhileAHold, true)
    assert.equal(resA.content, 'alpha\nupdated-a\n')
    assert.equal(fileMutationQueueSize(), 0)
  })
})

describe('ScopedNodeFs.editText and ScopedNodeFs.updateTextCas', () => {
  test('BOM/CRLF preservation, CAS conflict, error codes, fuzzy toggle, redact/transformContent, maxBytes, strict UTF-8, and symlink escape', async (t) => {
    const base = useTempDir(t, 'helmx-scoped-edit-')
    const vault = path.join(base, 'vault')
    const outside = path.join(base, 'outside')
    await mkdir(vault, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'secret.md'), 'outside\n', 'utf8')

    const fabric = createEnvFabric({})
    t.onTestFinished(async () => {
      await fabric.dispose()
    })
    const fs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: vault })

    const detailsOf = (e: HelmxError): Record<string, unknown> =>
      typeof e.details === 'object' && e.details !== null ? (e.details as Record<string, unknown>) : {}

    // 1. BOM + CRLF preservation & CAS matching
    await fs.createExclusive('notes/doc.md', '\uFEFFline1\r\n“smart”\r\nline3\r\n', { mkdirParents: true })
    const initial = await fs.readText('notes/doc.md')

    // Stale CAS -> 409 conflict
    await assert.rejects(
      () => fs.editText('notes/doc.md', [{ oldText: 'line1', newText: 'L1' }], { expectedSha256: '0'.repeat(64) }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'conflict' &&
        e.status === 409 &&
        detailsOf(e)['actualSha256'] === initial.sha256,
    )

    // Default fuzzy: false rejects smart quotes (400 edit_not_found, relative path only, never leaks vault absPath)
    await assert.rejects(
      () => fs.editText('notes/doc.md', [{ oldText: '"smart"', newText: '"plain"' }]),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'edit_not_found' &&
        e.status === 400 &&
        detailsOf(e)['path'] === 'notes/doc.md' &&
        detailsOf(e)['editIndex'] === 0 &&
        e.message.includes('notes/doc.md') &&
        !e.message.includes(vault),
    )

    // Explicit fuzzy: true matches smart quote, preserves BOM & CRLF
    const fuzzyRes = await fs.editText(
      'notes/doc.md',
      [
        { oldText: 'line1', newText: 'LINE1' },
        { oldText: '"smart"', newText: '"plain"' },
      ],
      { expectedSha256: initial.sha256, fuzzy: true },
    )
    assert.equal(fuzzyRes.changed, true)
    assert.equal(fuzzyRes.totalReplacements, 2)
    assert.equal(fuzzyRes.content, '\uFEFFLINE1\r\n"plain"\r\nline3\r\n')
    assert.equal(await readFile(path.join(vault, 'notes/doc.md'), 'utf8'), '\uFEFFLINE1\r\n"plain"\r\nline3\r\n')

    // No-op edit skips write and reports changed: false
    const noopRes = await fs.editText('notes/doc.md', [{ oldText: 'LINE1', newText: 'LINE1' }])
    assert.equal(noopRes.changed, false)
    assert.equal(noopRes.sha256, fuzzyRes.sha256)

    // 2. Ambiguous (409 edit_ambiguous with lines & secret redaction)
    const secret = 'tok-scoped-secret-42'
    const redact = (s: string) => s.replaceAll(secret, '[REDACTED]')
    await fs.createExclusive('notes/dup.md', `head\n${secret} dup\nmid\n${secret} dup\n`, { mkdirParents: true })
    await assert.rejects(
      () => fs.editText('notes/dup.md', [{ oldText: `${secret} dup`, newText: 'once' }], { redact }),
      (e: unknown) => {
        if (!(e instanceof HelmxError) || e.code !== 'edit_ambiguous' || e.status !== 409) return false
        const details = detailsOf(e)
        return (
          details['matchCount'] === 2 &&
          Array.isArray(details['lines']) &&
          (details['lines'] as number[]).join(',') === '2,4' &&
          !e.message.includes(secret) &&
          !e.message.includes(vault)
        )
      },
    )

    // 3. Overlap (409 edit_overlap)
    await fs.createExclusive('notes/overlap.md', 'alpha beta gamma\n')
    await assert.rejects(
      () =>
        fs.editText('notes/overlap.md', [
          { oldText: 'alpha beta', newText: 'A' },
          { oldText: 'beta gamma', newText: 'B' },
        ]),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'edit_overlap' &&
        e.status === 409 &&
        detailsOf(e)['editIndex'] === 0 &&
        detailsOf(e)['conflictingEditIndex'] === 1,
    )

    // 4. Embedded match guard on replaceAll (409 edit_embedded_match)
    await fs.createExclusive('notes/ident.md', 'Context and createContext\n')
    await assert.rejects(
      () => fs.editText('notes/ident.md', [{ oldText: 'Context', newText: 'Ctx', replaceAll: true }]),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'edit_embedded_match' &&
        e.status === 409 &&
        detailsOf(e)['surroundingToken'] === 'createContext',
    )

    // 5. transformContent (e.g. secret redaction before disk write) + maxBytes (413)
    const transformed = await fs.editText(
      'notes/ident.md',
      [{ oldText: 'Context', newText: secret, replaceAll: true, allowEmbeddedMatch: true }],
      { redact, transformContent: redact },
    )
    assert.equal(transformed.content, '[REDACTED] and create[REDACTED]\n')
    assert.equal(await readFile(path.join(vault, 'notes/ident.md'), 'utf8'), '[REDACTED] and create[REDACTED]\n')

    await assert.rejects(
      () => fs.editText('notes/overlap.md', [{ oldText: 'alpha', newText: 'x'.repeat(100) }], { maxBytes: 32 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'payload_too_large' && e.status === 413,
    )

    // 6. updateTextCas: CAS conflict, maxBytes, unchanged skip
    const curOverlap = await fs.readText('notes/overlap.md')
    await assert.rejects(
      () => fs.updateTextCas('notes/overlap.md', ({ content }) => `${content}x`, { expectedSha256: 'f'.repeat(64) }),
      (e: unknown) => e instanceof HelmxError && e.code === 'conflict' && e.status === 409,
    )
    const sameRes = await fs.updateTextCas('notes/overlap.md', ({ content }) => content, {
      expectedSha256: curOverlap.sha256,
    })
    assert.equal(sameRes.changed, false)

    await assert.rejects(
      () => fs.updateTextCas('notes/overlap.md', () => 'z'.repeat(64), { maxBytes: 32 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'payload_too_large' && e.status === 413,
    )

    // 7. Strict UTF-8 rejection (400 invalid_utf8) without corrupting file
    const badBytes = Buffer.from([0x68, 0x69, 0xff, 0xfe, 0x0a])
    await writeFile(path.join(vault, 'corrupt.bin'), badBytes)
    await assert.rejects(
      () => fs.editText('corrupt.bin', [{ oldText: 'hi', newText: 'bye' }]),
      (e: unknown) => e instanceof HelmxError && e.code === 'invalid_utf8' && e.status === 400,
    )
    await assert.rejects(
      () => fs.updateTextCas('corrupt.bin', ({ content }) => content),
      (e: unknown) => e instanceof HelmxError && e.code === 'invalid_utf8' && e.status === 400,
    )
    assert.deepEqual(await readFile(path.join(vault, 'corrupt.bin')), badBytes)

    // 8. Symlink escape rejection (403 path_escape)
    await symlink(path.join(outside, 'secret.md'), path.join(vault, 'escape.md'))
    await symlink(path.join(vault, 'missing-target.md'), path.join(vault, 'dangling.md'))
    for (const op of [
      () => fs.editText('escape.md', [{ oldText: 'outside', newText: 'hacked' }]),
      () => fs.editText('dangling.md', [{ oldText: 'a', newText: 'b' }]),
      () => fs.updateTextCas('escape.md', ({ content }) => content),
      () => fs.updateTextCas('dangling.md', ({ content }) => content),
    ]) {
      await assert.rejects(
        op,
        (e: unknown) => e instanceof HelmxError && e.code === 'path_escape' && e.status === 403,
      )
    }
    assert.equal(await readFile(path.join(outside, 'secret.md'), 'utf8'), 'outside\n')
    assert.equal(fileMutationQueueSize(), 0)
  })

  test('in-lock offline recheck, writeTextCas CAS fallbacks, editText transformContent guards, renameDir pre-lock check, and binary stream budget/abort', async (t) => {
    const dir = useTempDir(t, 'helmx-scoped-edge-guards-')
    const fabric = createEnvFabric({})
    t.onTestFinished(async () => {
      await fabric.dispose()
    })
    const localFs = fabric.execution.scopedFs({ nodeId: 'local', rootPath: dir })
    await localFs.createExclusive('a.md', 'hello world\n')

    // 1. editText: pre-transform maxBytes rejects BEFORE invoking transformContent; non-string / Promise return rejected
    let transformCalled = false
    await assert.rejects(
      () =>
        localFs.editText('a.md', [{ oldText: 'world', newText: 'x'.repeat(64) }], {
          maxBytes: 24,
          transformContent: (next) => {
            transformCalled = true
            return next
          },
        }),
      (e: unknown) => e instanceof HelmxError && e.code === 'payload_too_large' && e.status === 413,
    )
    assert.equal(transformCalled, false)

    await assert.rejects(
      () =>
        localFs.editText('a.md', [{ oldText: 'world', newText: 'ok' }], {
          transformContent: (() => Promise.resolve('async-nope')) as unknown as (content: string) => string,
        }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'validation_error' &&
        e.status === 400 &&
        e.message === 'transformContent must return a string',
    )

    // 2. createExclusive / writeBinary maxBytes enforcement
    await assert.rejects(
      () => localFs.createExclusive('big.txt', '123456789', { maxBytes: 4 }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'payload_too_large' &&
        e.status === 413 &&
        e.message.includes("content for 'big.txt'"),
    )
    await assert.rejects(
      () => localFs.writeBinary('big.bin', new Uint8Array([1, 2, 3, 4, 5]), { maxBytes: 4 }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'payload_too_large' &&
        e.status === 413 &&
        e.message.includes("binary payload for 'big.bin'"),
    )

    // 3. renameDir descendant check fails before acquiring canonRoot lock (no lock_reentrant)
    await localFs.createDir('parent/child', { recursive: true })
    const canonRoot = await localFs.canonicalRoot()
    await fabric.execution.withTargetLock({ nodeId: 'local', path: canonRoot }, async () => {
      await assert.rejects(
        () => localFs.renameDir('parent', 'parent/child/nested'),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
      )
    })

    // 4. Remote mock: queued waiter sees node_offline after lock release; text-only CAS & disappeared file;
    //    openBinaryStream mid-stream maxBytes overflow and mid-stream abort both close reader handle.
    let online = true
    let writeCount = 0
    let readerClosedCount = 0
    let disappearOnRead = false
    const files = new Map<string, { kind: 'file' | 'directory' | 'symlink'; bytes?: Uint8Array; canonical?: string }>([
      ['/vault', { kind: 'directory', canonical: '/vault' }],
      ['/vault/doc.md', { kind: 'file', bytes: new TextEncoder().encode('v1'), canonical: '/vault/doc.md' }],
      ['/vault/grow.bin', { kind: 'file', bytes: new Uint8Array(6000).fill(0x41), canonical: '/vault/grow.bin' }],
    ])
    const baseEnv = makeRemoteMockEnv('edge-node', 'posix', files)
    const textOnlyEnv: ExecutionEnv = {
      ...baseEnv,
      readBinaryFile: undefined as unknown as ExecutionEnv['readBinaryFile'],
      readTextFile: async (p, ctx) => {
        if (disappearOnRead) return err(new FileError('not_found', 'gone', p))
        return baseEnv.readTextFile(p, ctx)
      },
      writeFile: async (p, content, ctx) => {
        writeCount += 1
        return baseEnv.writeFile(p, content, ctx)
      },
      openBinaryReader: async (p): Promise<Result<BinaryReader, FileError>> => {
        const chunkA = new Uint8Array(4096).fill(0x41)
        const chunkB = new Uint8Array(4096).fill(0x42)
        return ok({
          // Report 6000 bytes upfront (under maxBytes=6000), then actually serve 4096 + 4096 = 8192 bytes.
          info: async () => ok({ name: 'grow.bin', path: p, kind: 'file', size: 6000, mtimeMs: 12345 }),
          read: async (offset) => ok(offset === 0 ? chunkA : chunkB),
          scanLines: async () => err(new FileError('not_supported', 'not supported', p)),
          close: async () => {
            readerClosedCount += 1
          },
        })
      },
    }
    const withTargetLock = createTargetLock({ nodePlatformOf: () => 'linux' })
    const remoteFs = createScopedNodeFs(
      {
        isOnline: () => online,
        nodePlatformOf: () => 'linux',
        envFor: () => textOnlyEnv,
        scanTree: async () => ({ entries: [], truncated: false }),
        withTargetLock,
      },
      { nodeId: 'edge-node', rootPath: '/vault' },
    )

    // 4a. writeTextCas without readBinaryFile: missing file, disappeared file, mismatch, then match
    const detailsOf = (e: HelmxError): Record<string, unknown> =>
      typeof e.details === 'object' && e.details !== null ? (e.details as Record<string, unknown>) : {}
    const docSnap = await remoteFs.readText('doc.md')
    await assert.rejects(
      () => remoteFs.writeTextCas('missing.md', 'x', { expectedSha256: docSnap.sha256 }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'conflict' &&
        e.status === 409 &&
        detailsOf(e)['actualSha256'] === null &&
        e.message.includes('does not exist'),
    )
    disappearOnRead = true
    await assert.rejects(
      () => remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: docSnap.sha256 }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'conflict' &&
        e.status === 409 &&
        detailsOf(e)['actualSha256'] === null &&
        e.message.includes('file disappeared before write'),
    )
    disappearOnRead = false
    await assert.rejects(
      () => remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: '0'.repeat(64) }),
      (e: unknown) =>
        e instanceof HelmxError &&
        e.code === 'conflict' &&
        e.status === 409 &&
        detailsOf(e)['actualSha256'] === docSnap.sha256,
    )
    const casOk = await remoteFs.writeTextCas('doc.md', 'v2', { expectedSha256: docSnap.sha256 })
    assert.equal(casOk.size, 2)
    assert.equal(writeCount, 1)

    // 4b. Queued writer sees node_offline inside withLockedTarget after lock is released
    const gate = deferred<void>()
    const entered = deferred<void>()
    const queued = deferred<void>()
    const holder = withTargetLock({ nodeId: 'edge-node', path: '/vault/doc.md' }, async () => {
      entered.resolve()
      await gate.promise
    })
    await entered.promise
    const offQueue = onFileMutationEnqueue((ev) => {
      if (ev.waiting && ev.key === 'remote:edge-node\u0000/vault/doc.md') queued.resolve()
    })
    const waiter = remoteFs.writeTextCas('doc.md', 'v3')
    await queued.promise
    offQueue()
    online = false
    gate.resolve()
    await holder
    await assert.rejects(
      () => waiter,
      (e: unknown) => e instanceof HelmxError && e.code === 'node_offline' && e.status === 409,
    )
    assert.equal(writeCount, 1)
    online = true

    // 4c. openBinaryStream mid-stream maxBytes overflow closes reader and errors 413
    const overStream = await remoteFs.openBinaryStream('grow.bin', { chunkBytes: 4096, maxBytes: 6000 })
    const overReader = overStream.stream.getReader()
    const first = await overReader.read()
    assert.equal(first.done, false)
    assert.equal(first.value?.byteLength, 4096)
    await assert.rejects(
      () => overReader.read(),
      (e: unknown) => e instanceof HelmxError && e.code === 'payload_too_large' && e.status === 413,
    )
    assert.equal(readerClosedCount, 1)

    // 4d. openBinaryStream mid-stream abort closes reader and errors 499
    const ac = new AbortController()
    const abortStream = await remoteFs.openBinaryStream('grow.bin', { chunkBytes: 4096, signal: ac.signal })
    const abortReader = abortStream.stream.getReader()
    await abortReader.read()
    ac.abort()
    await assert.rejects(
      () => abortReader.read(),
      (e: unknown) => e instanceof HelmxError && e.code === 'aborted' && e.status === 499,
    )
    assert.equal(readerClosedCount, 2)
    assert.equal(fileMutationQueueSize(), 0)
  })
})
