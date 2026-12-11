/**
 * Unit tests for `@helmx/env-io` TOCTOU-safe `readFileBounded`, `isAbsentFileError`, and `isPathWithin`:
 * - absence classification (`not_found` / `is_directory` / `EISDIR` vs explicit refusals like `aborted` / `permission_denied`);
 * - POSIX and Win32 lexical containment (`isPathWithin`);
 * - full read pipeline: byte budget pre-check & post-read check, binary NUL probe, TOCTOU size/mtime/short-read guards,
 *   local post-open containment (`realpathSync.native` / `lstat` / `fstat`) & remote post-open `canonicalPath` re-check;
 * - cancellation context propagation and uncancelled `closeContext` guarantee in `finally`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import {
  isAbsentFileError,
  isPathWithin,
  readFileBounded,
  type BoundedBinaryReader,
  type BoundedFileInfo,
  type BoundedFileIoResult,
  type BoundedFileReaderEnv,
} from '../src/index.js'

interface FakeContext {
  readonly label: string
  readonly abortSignal?: AbortSignal
}

const BG_CTX: FakeContext = { label: 'background' }

function makeAbortCtx(signal: AbortSignal): FakeContext {
  return { label: 'cancellable', abortSignal: signal }
}

interface FakeFileEntry {
  canonicalPath?: string
  bytes?: Uint8Array
  kind?: string
  size?: number
  mtimeMs?: number
  afterInfo?: BoundedFileIoResult<BoundedFileInfo>
  infoError?: { code: string; message: string }
  readError?: { code: string; message: string }
  openError?: { code: string; message: string }
  canonicalError?: { code: string; message: string }
}

function createFakeEnv(
  id: string,
  entries: Record<string, FakeFileEntry>,
  hooks: {
    onCanonical?: (path: string, ctx: FakeContext, callIndex: number) => BoundedFileIoResult<string> | undefined
    onRead?: (offset: number, length: number, ctx: FakeContext) => BoundedFileIoResult<Uint8Array> | undefined
    onClose?: (ctx: FakeContext) => void
  } = {},
): {
  env: BoundedFileReaderEnv<FakeContext>
  calls: { canonical: Array<{ path: string; ctx: FakeContext }>; open: Array<{ path: string; noFollow?: boolean; ctx: FakeContext }>; info: FakeContext[]; read: Array<{ offset: number; length: number; ctx: FakeContext }>; close: FakeContext[] }
} {
  const calls = {
    canonical: [] as Array<{ path: string; ctx: FakeContext }>,
    open: [] as Array<{ path: string; noFollow?: boolean; ctx: FakeContext }>,
    info: [] as FakeContext[],
    read: [] as Array<{ offset: number; length: number; ctx: FakeContext }>,
    close: [] as FakeContext[],
  }
  const env: BoundedFileReaderEnv<FakeContext> = {
    id,
    async canonicalPath(path, ctx) {
      const idx = calls.canonical.length
      calls.canonical.push({ path, ctx })
      if (ctx.abortSignal?.aborted) {
        return { ok: false, error: { code: 'aborted', message: 'aborted' } }
      }
      const override = hooks.onCanonical?.(path, ctx, idx)
      if (override !== undefined) return override
      const entry = entries[path]
      if (!entry) return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
      if (entry.canonicalError) return { ok: false, error: entry.canonicalError }
      return { ok: true, value: entry.canonicalPath ?? path }
    },
    async openBinaryReader(path, options, ctx) {
      calls.open.push({ path, noFollow: options?.noFollow, ctx })
      if (ctx.abortSignal?.aborted) {
        return { ok: false, error: { code: 'aborted', message: 'aborted' } }
      }
      const entry = Object.values(entries).find((e, i) => (e.canonicalPath ?? Object.keys(entries)[i]) === path) ?? entries[path]
      if (!entry) return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
      if (entry.openError) return { ok: false, error: entry.openError }
      const bytes = entry.bytes ?? new Uint8Array()
      const baseInfo: BoundedFileInfo = {
        kind: entry.kind ?? 'file',
        size: entry.size ?? bytes.byteLength,
        mtimeMs: entry.mtimeMs ?? 1_000,
      }
      let infoCount = 0
      const reader: BoundedBinaryReader<FakeContext> = {
        async info(infoCtx) {
          calls.info.push(infoCtx)
          if (infoCtx.abortSignal?.aborted) {
            return { ok: false, error: { code: 'aborted', message: 'aborted' } }
          }
          infoCount += 1
          if (infoCount === 1) {
            return entry.infoError ? { ok: false, error: entry.infoError } : { ok: true, value: baseInfo }
          }
          return entry.afterInfo ?? { ok: true, value: baseInfo }
        },
        async read(offset, length, readCtx) {
          calls.read.push({ offset, length, ctx: readCtx })
          if (readCtx.abortSignal?.aborted) {
            return { ok: false, error: { code: 'aborted', message: 'aborted' } }
          }
          const override = hooks.onRead?.(offset, length, readCtx)
          if (override !== undefined) return override
          if (entry.readError) return { ok: false, error: entry.readError }
          return { ok: true, value: bytes.subarray(offset, offset + length) }
        },
        async close(closeCtx) {
          calls.close.push(closeCtx)
          hooks.onClose?.(closeCtx)
        },
      }
      return { ok: true, value: reader }
    },
  }
  return { env, calls }
}

describe('env-io bounded-file-reader', () => {
  test('isAbsentFileError distinguishes absence from explicit operational errors', () => {
    assert.equal(isAbsentFileError({ code: 'not_found', message: 'missing' }), true)
    assert.equal(isAbsentFileError({ code: 'is_directory', message: 'dir' }), true)
    assert.equal(isAbsentFileError({ code: 'unknown', message: 'EISDIR: illegal operation on a directory' }), true)

    assert.equal(isAbsentFileError({ code: 'aborted', message: 'aborted' }), false)
    assert.equal(isAbsentFileError({ code: 'permission_denied', message: 'EACCES' }), false)
    assert.equal(isAbsentFileError({ code: 'invalid', message: 'Refusing to follow a symbolic link' }), false)
    assert.equal(isAbsentFileError({ code: 'not_directory', message: 'ENOTDIR' }), false)
  })

  test('isPathWithin enforces POSIX and Win32 lexical containment boundaries', () => {
    assert.equal(isPathWithin('/repo', '/repo'), true)
    assert.equal(isPathWithin('/repo/sub/file.ts', '/repo'), true)
    assert.equal(isPathWithin('/repo/sub/file.ts', '/repo/'), true)
    assert.equal(isPathWithin('/repo-evil/file.ts', '/repo'), false)
    assert.equal(isPathWithin('/a/b', '/'), true)

    assert.equal(isPathWithin('C:\\Repo\\Sub\\a.ts', 'c:\\repo'), true)
    assert.equal(isPathWithin('c:\\repo', 'C:\\Repo'), true)
    assert.equal(isPathWithin('C:\\Repo\\a.ts', 'C:\\Repo\\'), true)
    assert.equal(isPathWithin('C:\\RepoEvil\\a.ts', 'C:\\Repo'), false)
  })

  test('readFileBounded enforces absence, budgets, binary probe, TOCTOU guards, and always closes handle', async () => {
    const enc = new TextEncoder()

    // 1. Happy path + custom decoder + noFollow=true + maxBytes+1 read window
    {
      const payload = enc.encode('hello 世界')
      const { env, calls } = createFakeEnv('remote:box', {
        '/repo/a.txt': { bytes: payload },
        '/repo': { kind: 'directory' },
      })
      const res = await readFileBounded(env, '/repo/a.txt', {
        maxBytes: 64,
        withinDir: '/repo',
        decoder: new TextDecoder('utf-8'),
        context: BG_CTX,
      })
      assert.deepEqual(res, { kind: 'content', text: 'hello 世界' })
      assert.equal(calls.open[0]?.noFollow, true)
      assert.deepEqual(calls.read.map((r) => [r.offset, r.length]), [[0, 65]])
      assert.deepEqual(calls.close, [BG_CTX])
    }

    // 2. Absence at canonicalPath / withinDir / openBinaryReader / remote post-open re-check
    {
      const { env } = createFakeEnv('remote:box', {
        '/dir': { canonicalError: { code: 'is_directory', message: 'dir' } },
        '/eisdir': { openError: { code: 'unknown', message: 'EISDIR: read failed' } },
        '/file.txt': { bytes: enc.encode('ok') },
      })
      assert.deepEqual(await readFileBounded(env, '/missing.txt', { maxBytes: 16, context: BG_CTX }), { kind: 'absent' })
      assert.deepEqual(await readFileBounded(env, '/dir', { maxBytes: 16, context: BG_CTX }), { kind: 'absent' })
      assert.deepEqual(await readFileBounded(env, '/eisdir', { maxBytes: 16, context: BG_CTX }), { kind: 'absent' })
      assert.deepEqual(
        await readFileBounded(env, '/file.txt', { maxBytes: 16, withinDir: '/missing-root', context: BG_CTX }),
        { kind: 'absent' },
      )
    }

    // 3. Size pre-check refuses before reading and still closes handle
    {
      const { env, calls } = createFakeEnv('remote:box', {
        '/big.txt': { bytes: enc.encode('x'.repeat(100)), size: 100 },
      })
      const res = await readFileBounded(env, '/big.txt', { maxBytes: 32, context: BG_CTX })
      assert.deepEqual(res, { kind: 'refused', failure: { stage: 'size_exceeded', size: 100, maxBytes: 32 } })
      assert.equal(calls.read.length, 0, 'size_exceeded must short-circuit before reader.read')
      assert.equal(calls.close.length, 1, 'reader.close must run in finally')
    }

    // 4. Read exceeding budget (file grew after initial info) -> read_exceeded
    {
      const { env } = createFakeEnv('remote:box', {
        '/growing.txt': { bytes: enc.encode('0123456789'), size: 4 },
      })
      const res = await readFileBounded(env, '/growing.txt', { maxBytes: 4, context: BG_CTX })
      assert.deepEqual(res, { kind: 'refused', failure: { stage: 'read_exceeded', bytesRead: 5, maxBytes: 4 } })
    }

    // 5. Post-read metadata change -> file_changed; short read -> size_mismatch; non-regular -> not_regular_file
    {
      const { env } = createFakeEnv('remote:box', {
        '/changed.txt': {
          bytes: enc.encode('abc'),
          size: 3,
          mtimeMs: 100,
          afterInfo: { ok: true, value: { kind: 'file', size: 3, mtimeMs: 200 } },
        },
        '/short.txt': { bytes: enc.encode('ab'), size: 5, mtimeMs: 100 },
        '/special': { kind: 'symlink', bytes: enc.encode('x') },
      })
      assert.deepEqual(await readFileBounded(env, '/changed.txt', { maxBytes: 16, context: BG_CTX }), {
        kind: 'refused',
        failure: { stage: 'file_changed', beforeSize: 3, afterSize: 3, beforeMtime: 100, afterMtime: 200 },
      })
      assert.deepEqual(await readFileBounded(env, '/short.txt', { maxBytes: 16, context: BG_CTX }), {
        kind: 'refused',
        failure: { stage: 'size_mismatch', bytesRead: 2, stableSize: 5 },
      })
      assert.deepEqual(await readFileBounded(env, '/special', { maxBytes: 16, context: BG_CTX }), {
        kind: 'refused',
        failure: { stage: 'not_regular_file', fileKind: 'symlink' },
      })
    }

    // 6. Binary probe honors rejectBinary flag and 8192-byte probe prefix
    {
      const withNull = new Uint8Array([0x61, 0x00, 0x62])
      const nullAfterProbe = new Uint8Array(8200).fill(0x61)
      nullAfterProbe[8195] = 0
      const { env } = createFakeEnv('remote:box', {
        '/bin': { bytes: withNull },
        '/late-null': { bytes: nullAfterProbe },
      })
      assert.deepEqual(await readFileBounded(env, '/bin', { maxBytes: 16, rejectBinary: true, context: BG_CTX }), {
        kind: 'refused',
        failure: { stage: 'binary_file', size: 3 },
      })
      const allowed = await readFileBounded(env, '/bin', { maxBytes: 16, context: BG_CTX })
      assert.equal(allowed.kind, 'content')
      const lateAllowed = await readFileBounded(env, '/late-null', { maxBytes: 16_384, rejectBinary: true, context: BG_CTX })
      assert.equal(lateAllowed.kind, 'content')
    }

    // 7. Remote post-open canonicalPath swap & escape refusals
    {
      const { env } = createFakeEnv(
        'remote:box',
        {
          '/repo': { kind: 'directory' },
          '/repo/file.txt': { bytes: enc.encode('ok') },
          '/outside/secret.txt': { bytes: enc.encode('secret') },
        },
        {
          onCanonical(path, _ctx, idx) {
            // 3rd canonical call is the post-open re-check for `/repo/file.txt`
            if (path === '/repo/file.txt' && idx === 2) {
              return { ok: true, value: '/outside/secret.txt' }
            }
            return undefined
          },
        },
      )
      assert.deepEqual(
        await readFileBounded(env, '/repo/file.txt', { maxBytes: 16, withinDir: '/repo', context: BG_CTX }),
        { kind: 'refused', failure: { stage: 'outside_dir' } },
      )
      assert.deepEqual(
        await readFileBounded(env, '/outside/secret.txt', { maxBytes: 16, withinDir: '/repo', context: BG_CTX }),
        { kind: 'refused', failure: { stage: 'outside_dir' } },
      )
    }
  })

  test('readFileBounded propagates AbortSignal context and closes handle with uncancelled closeContext', async () => {
    // 1. Pre-aborted signal refuses at canonical stage (never misclassified as absent)
    {
      const ac = new AbortController()
      ac.abort()
      const abortCtx = makeAbortCtx(ac.signal)
      const { env, calls } = createFakeEnv('remote:box', {
        '/a.txt': { bytes: new TextEncoder().encode('hello') },
      })
      const res = await readFileBounded(env, '/a.txt', {
        maxBytes: 64,
        context: abortCtx,
        closeContext: BG_CTX,
      })
      assert.deepEqual(res, { kind: 'refused', failure: { stage: 'canonical', code: 'aborted', message: 'aborted' } })
      assert.equal(calls.canonical[0]?.ctx, abortCtx)
      assert.equal(calls.open.length, 0)
    }

    // 2. Mid-read abort refuses at read stage and passes uncancelled closeContext to reader.close()
    {
      const ac = new AbortController()
      const abortCtx = makeAbortCtx(ac.signal)
      const { env, calls } = createFakeEnv(
        'remote:box',
        { '/a.txt': { bytes: new TextEncoder().encode('hello') } },
        {
          onRead() {
            ac.abort()
            return { ok: false, error: { code: 'aborted', message: 'cancelled during read' } }
          },
        },
      )
      const res = await readFileBounded(env, '/a.txt', {
        maxBytes: 64,
        context: abortCtx,
        closeContext: BG_CTX,
      })
      assert.deepEqual(res, {
        kind: 'refused',
        failure: { stage: 'read', code: 'aborted', message: 'cancelled during read' },
      })
      assert.equal(calls.read[0]?.ctx, abortCtx)
      assert.deepEqual(calls.close, [BG_CTX], 'finally close must receive uncancelled closeContext')
    }

    // 3. Thrown read error still invokes reader.close(closeContext)
    {
      const ac = new AbortController()
      const abortCtx = makeAbortCtx(ac.signal)
      const { env, calls } = createFakeEnv(
        'remote:box',
        { '/a.txt': { bytes: new TextEncoder().encode('hello') } },
        {
          onRead() {
            ac.abort()
            throw new Error('transport lost')
          },
        },
      )
      await assert.rejects(
        () => readFileBounded(env, '/a.txt', { maxBytes: 64, context: abortCtx, closeContext: BG_CTX }),
        /transport lost/,
      )
      assert.deepEqual(calls.close, [BG_CTX])
    }
  })

  test('readFileBounded node:local post-open verification catches intermediate symlink swaps', async (t) => {
    if (process.platform === 'win32') t.skip('POSIX symlink swap test requires unprivileged symlink creation')
    const base = await makeTempDir('helmx-envio-bounded-')
    t.onTestFinished(() => cleanupDir(base))

    const realRoot = join(base, 'root')
    const subDir = join(realRoot, 'sub')
    const outsideDir = join(base, 'outside')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const insideFile = join(subDir, 'note.txt')
    writeFileSync(insideFile, 'SAFE_CONTENT')
    writeFileSync(join(outsideDir, 'note.txt'), 'OUTSIDE_LEAK')
    const st = statSync(insideFile)

    const canonicalRealRoot = realpathSync.native(realRoot)
    const canonicalInsideFile = realpathSync.native(insideFile)
    const linkRoot = join(base, 'link-root')
    symlinkSync(realRoot, linkRoot)

    // 1. Valid local read with symlinked withinDir resolves cleanly
    const okEnv: BoundedFileReaderEnv<FakeContext> = {
      id: 'node:local',
      async canonicalPath(p) {
        return { ok: true, value: realpathSync.native(p) }
      },
      async openBinaryReader() {
        const bytes = new TextEncoder().encode('SAFE_CONTENT')
        return {
          ok: true,
          value: {
            async info() {
              return { ok: true, value: { kind: 'file', size: st.size, mtimeMs: st.mtimeMs } }
            },
            async read() {
              return { ok: true, value: bytes }
            },
            async close() {},
          },
        }
      },
    }
    assert.deepEqual(
      await readFileBounded(okEnv, insideFile, { maxBytes: 1024, withinDir: linkRoot, context: BG_CTX }),
      { kind: 'content', text: 'SAFE_CONTENT' },
    )

    // 2. Intermediate symlink swap between canonicalPath and post-open verification is blocked
    const swapEnv: BoundedFileReaderEnv<FakeContext> = {
      id: 'node:local',
      async canonicalPath(p) {
        return { ok: true, value: p === realRoot ? canonicalRealRoot : canonicalInsideFile }
      },
      async openBinaryReader() {
        renameSync(subDir, join(base, 'parked-sub'))
        symlinkSync(outsideDir, subDir)
        const bytes = new TextEncoder().encode('OUTSIDE_LEAK')
        return {
          ok: true,
          value: {
            async info() {
              return { ok: true, value: { kind: 'file', size: st.size, mtimeMs: st.mtimeMs } }
            },
            async read() {
              return { ok: true, value: bytes }
            },
            async close() {},
          },
        }
      },
    }
    assert.deepEqual(
      await readFileBounded(swapEnv, insideFile, { maxBytes: 1024, withinDir: realRoot, context: BG_CTX }),
      { kind: 'refused', failure: { stage: 'outside_dir' } },
    )
  })
})
