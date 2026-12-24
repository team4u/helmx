import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import {
  isAbsentFileError, isPathWithin, readFileBounded,
  type BoundedBinaryReader, type BoundedFileInfo, type BoundedFileIoResult, type BoundedFileReaderEnv,
} from '../src/index.js'

interface FakeContext { readonly label: string; readonly abortSignal?: AbortSignal }
interface FakeFileEntry {
  canonicalPath?: string; bytes?: Uint8Array; kind?: string; size?: number; mtimeMs?: number
  afterInfo?: BoundedFileIoResult<BoundedFileInfo>
  infoError?: { code: string; message: string }; readError?: { code: string; message: string }
  openError?: { code: string; message: string }; canonicalError?: { code: string; message: string }
}

const BG_CTX: FakeContext = { label: 'background' }
const enc = new TextEncoder()
const abortedErr = { ok: false as const, error: { code: 'aborted', message: 'aborted' } }

function createFakeEnv(
  id: string,
  entries: Record<string, FakeFileEntry>,
  hooks: {
    onCanonical?: (path: string, ctx: FakeContext, idx: number) => BoundedFileIoResult<string> | undefined
    onRead?: (offset: number, length: number, ctx: FakeContext) => BoundedFileIoResult<Uint8Array> | undefined
  } = {},
) {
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
      if (ctx.abortSignal?.aborted) return abortedErr
      const override = hooks.onCanonical?.(path, ctx, idx)
      if (override !== undefined) return override
      const entry = entries[path]
      if (!entry) return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
      if (entry.canonicalError) return { ok: false, error: entry.canonicalError }
      return { ok: true, value: entry.canonicalPath ?? path }
    },
    async openBinaryReader(path, options, ctx) {
      calls.open.push({ path, noFollow: options?.noFollow, ctx })
      if (ctx.abortSignal?.aborted) return abortedErr
      const entry = Object.values(entries).find((e, i) => (e.canonicalPath ?? Object.keys(entries)[i]) === path) ?? entries[path]
      if (!entry) return { ok: false, error: { code: 'not_found', message: `ENOENT: ${path}` } }
      if (entry.openError) return { ok: false, error: entry.openError }
      const bytes = entry.bytes ?? new Uint8Array()
      const baseInfo: BoundedFileInfo = { kind: entry.kind ?? 'file', size: entry.size ?? bytes.byteLength, mtimeMs: entry.mtimeMs ?? 1_000 }
      let infoCount = 0
      const reader: BoundedBinaryReader<FakeContext> = {
        async info(infoCtx) {
          calls.info.push(infoCtx)
          if (infoCtx.abortSignal?.aborted) return abortedErr
          if (++infoCount === 1) return entry.infoError ? { ok: false, error: entry.infoError } : { ok: true, value: baseInfo }
          return entry.afterInfo ?? { ok: true, value: baseInfo }
        },
        async read(offset, length, readCtx) {
          calls.read.push({ offset, length, ctx: readCtx })
          if (readCtx.abortSignal?.aborted) return abortedErr
          const override = hooks.onRead?.(offset, length, readCtx)
          if (override !== undefined) return override
          if (entry.readError) return { ok: false, error: entry.readError }
          return { ok: true, value: bytes.subarray(offset, offset + length) }
        },
        async close(closeCtx) { calls.close.push(closeCtx) },
      }
      return { ok: true, value: reader }
    },
  }
  return { env, calls }
}

describe('env-io bounded-file-reader', () => {
  test('isAbsentFileError and isPathWithin classify errors and enforce POSIX/Win32 containment', () => {
    for (const [err, expected] of [
      [{ code: 'not_found', message: 'missing' }, true],
      [{ code: 'is_directory', message: 'dir' }, true],
      [{ code: 'unknown', message: 'EISDIR: illegal operation on a directory' }, true],
      [{ code: 'aborted', message: 'aborted' }, false],
      [{ code: 'permission_denied', message: 'EACCES' }, false],
      [{ code: 'invalid', message: 'Refusing to follow a symbolic link' }, false],
      [{ code: 'not_directory', message: 'ENOTDIR' }, false],
    ] as const) {
      assert.equal(isAbsentFileError(err), expected)
    }

    for (const [p, base, expected] of [
      ['/repo', '/repo', true], ['/repo/sub/file.ts', '/repo', true], ['/repo/sub/file.ts', '/repo/', true],
      ['/repo-evil/file.ts', '/repo', false], ['/a/b', '/', true],
      ['C:\\Repo\\Sub\\a.ts', 'c:\\repo', true], ['c:\\repo', 'C:\\Repo', true],
      ['C:\\Repo\\a.ts', 'C:\\Repo\\', true], ['C:\\RepoEvil\\a.ts', 'C:\\Repo', false],
    ] as const) {
      assert.equal(isPathWithin(p, base), expected)
    }
  })

  test('readFileBounded enforces absence, budgets, binary probe, TOCTOU guards, and always closes handle', async () => {
    // 1. Happy path + custom decoder + noFollow=true + maxBytes+1 read window
    const ok = createFakeEnv('remote:box', { '/repo/a.txt': { bytes: enc.encode('hello 世界') }, '/repo': { kind: 'directory' } })
    assert.deepEqual(
      await readFileBounded(ok.env, '/repo/a.txt', { maxBytes: 64, withinDir: '/repo', decoder: new TextDecoder('utf-8'), context: BG_CTX }),
      { kind: 'content', text: 'hello 世界' },
    )
    assert.equal(ok.calls.open[0]?.noFollow, true)
    assert.deepEqual(ok.calls.read.map((r) => [r.offset, r.length]), [[0, 65]])
    assert.deepEqual(ok.calls.close, [BG_CTX])

    // 2. Absence cases
    const absEnv = createFakeEnv('remote:box', {
      '/dir': { canonicalError: { code: 'is_directory', message: 'dir' } },
      '/eisdir': { openError: { code: 'unknown', message: 'EISDIR: read failed' } },
      '/file.txt': { bytes: enc.encode('ok') },
    }).env
    for (const [p, withinDir] of [['/missing.txt', undefined], ['/dir', undefined], ['/eisdir', undefined], ['/file.txt', '/missing-root']] as const) {
      assert.deepEqual(await readFileBounded(absEnv, p, { maxBytes: 16, withinDir, context: BG_CTX }), { kind: 'absent' })
    }

    // 3. Size pre-check refuses before reading and closes handle
    const big = createFakeEnv('remote:box', { '/big.txt': { bytes: enc.encode('x'.repeat(100)), size: 100 } })
    assert.deepEqual(await readFileBounded(big.env, '/big.txt', { maxBytes: 32, context: BG_CTX }), { kind: 'refused', failure: { stage: 'size_exceeded', size: 100, maxBytes: 32 } })
    assert.deepEqual([big.calls.read.length, big.calls.close.length], [0, 1])

    // 4. Read exceeding budget, metadata change, short read, non-regular file
    const toctouEnv = createFakeEnv('remote:box', {
      '/growing.txt': { bytes: enc.encode('0123456789'), size: 4 },
      '/changed.txt': { bytes: enc.encode('abc'), size: 3, mtimeMs: 100, afterInfo: { ok: true, value: { kind: 'file', size: 3, mtimeMs: 200 } } },
      '/short.txt': { bytes: enc.encode('ab'), size: 5, mtimeMs: 100 },
      '/special': { kind: 'symlink', bytes: enc.encode('x') },
    }).env
    assert.deepEqual(await readFileBounded(toctouEnv, '/growing.txt', { maxBytes: 4, context: BG_CTX }), { kind: 'refused', failure: { stage: 'read_exceeded', bytesRead: 5, maxBytes: 4 } })
    assert.deepEqual(await readFileBounded(toctouEnv, '/changed.txt', { maxBytes: 16, context: BG_CTX }), { kind: 'refused', failure: { stage: 'file_changed', beforeSize: 3, afterSize: 3, beforeMtime: 100, afterMtime: 200 } })
    assert.deepEqual(await readFileBounded(toctouEnv, '/short.txt', { maxBytes: 16, context: BG_CTX }), { kind: 'refused', failure: { stage: 'size_mismatch', bytesRead: 2, stableSize: 5 } })
    assert.deepEqual(await readFileBounded(toctouEnv, '/special', { maxBytes: 16, context: BG_CTX }), { kind: 'refused', failure: { stage: 'not_regular_file', fileKind: 'symlink' } })

    // 5. Binary probe honors rejectBinary flag and 8192-byte probe prefix
    const nullAfterProbe = new Uint8Array(8200).fill(0x61)
    nullAfterProbe[8195] = 0
    const binEnv = createFakeEnv('remote:box', { '/bin': { bytes: new Uint8Array([0x61, 0x00, 0x62]) }, '/late-null': { bytes: nullAfterProbe } }).env
    assert.deepEqual(await readFileBounded(binEnv, '/bin', { maxBytes: 16, rejectBinary: true, context: BG_CTX }), { kind: 'refused', failure: { stage: 'binary_file', size: 3 } })
    assert.equal((await readFileBounded(binEnv, '/bin', { maxBytes: 16, context: BG_CTX })).kind, 'content')
    assert.equal((await readFileBounded(binEnv, '/late-null', { maxBytes: 16_384, rejectBinary: true, context: BG_CTX })).kind, 'content')

    // 6. Remote post-open canonicalPath swap & escape refusals
    const swapEnv = createFakeEnv(
      'remote:box',
      { '/repo': { kind: 'directory' }, '/repo/file.txt': { bytes: enc.encode('ok') }, '/outside/secret.txt': { bytes: enc.encode('secret') } },
      { onCanonical: (p, _c, idx) => (p === '/repo/file.txt' && idx === 2 ? { ok: true, value: '/outside/secret.txt' } : undefined) },
    ).env
    assert.deepEqual(await readFileBounded(swapEnv, '/repo/file.txt', { maxBytes: 16, withinDir: '/repo', context: BG_CTX }), { kind: 'refused', failure: { stage: 'outside_dir' } })
    assert.deepEqual(await readFileBounded(swapEnv, '/outside/secret.txt', { maxBytes: 16, withinDir: '/repo', context: BG_CTX }), { kind: 'refused', failure: { stage: 'outside_dir' } })
  })

  test('readFileBounded propagates AbortSignal context and closes handle with uncancelled closeContext', async () => {
    const makeAbort = () => { const ac = new AbortController(); return { ac, ctx: { label: 'cancellable', abortSignal: ac.signal } as FakeContext } }
    const pre = makeAbort()
    pre.ac.abort()
    const preEnv = createFakeEnv('remote:box', { '/a.txt': { bytes: enc.encode('hello') } })
    assert.deepEqual(await readFileBounded(preEnv.env, '/a.txt', { maxBytes: 64, context: pre.ctx, closeContext: BG_CTX }), { kind: 'refused', failure: { stage: 'canonical', code: 'aborted', message: 'aborted' } })
    assert.deepEqual([preEnv.calls.canonical[0]?.ctx, preEnv.calls.open.length], [pre.ctx, 0])

    const mid = makeAbort()
    const midEnv = createFakeEnv('remote:box', { '/a.txt': { bytes: enc.encode('hello') } }, { onRead: () => { mid.ac.abort(); return { ok: false, error: { code: 'aborted', message: 'cancelled during read' } } } })
    assert.deepEqual(await readFileBounded(midEnv.env, '/a.txt', { maxBytes: 64, context: mid.ctx, closeContext: BG_CTX }), { kind: 'refused', failure: { stage: 'read', code: 'aborted', message: 'cancelled during read' } })
    assert.deepEqual([midEnv.calls.read[0]?.ctx, midEnv.calls.close], [mid.ctx, [BG_CTX]])

    const thrown = makeAbort()
    const thrownEnv = createFakeEnv('remote:box', { '/a.txt': { bytes: enc.encode('hello') } }, { onRead: () => { thrown.ac.abort(); throw new Error('transport lost') } })
    await assert.rejects(() => readFileBounded(thrownEnv.env, '/a.txt', { maxBytes: 64, context: thrown.ctx, closeContext: BG_CTX }), /transport lost/)
    assert.deepEqual(thrownEnv.calls.close, [BG_CTX])
  })

  test('a resolved skill directory cannot be rebound to a new symlink target before open', async () => {
    const { env, calls } = createFakeEnv('remote:test', {
      '/workspace/skill': { canonicalPath: '/outside/skill' },
      '/workspace/skill/SKILL.md': { canonicalPath: '/outside/skill/SKILL.md' },
    })
    assert.deepEqual(await readFileBounded(env, '/workspace/skill/SKILL.md', {
      withinDir: '/workspace/skill', requireCanonicalRoot: true, maxBytes: 128, context: BG_CTX,
    }), { kind: 'refused', failure: { stage: 'outside_dir' } })
    assert.deepEqual(calls.open, [])
  })

  test('readFileBounded node:local post-open verification catches intermediate symlink swaps', async (t) => {
    if (process.platform === 'win32') t.skip('POSIX symlink swap test requires unprivileged symlink creation')
    const base = useTempDir(t, 'helmx-envio-bounded-')
    const [realRoot, outsideDir] = [join(base, 'root'), join(base, 'outside')]
    const subDir = join(realRoot, 'sub')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    const insideFile = join(subDir, 'note.txt')
    writeFileSync(insideFile, 'SAFE_CONTENT')
    writeFileSync(join(outsideDir, 'note.txt'), 'OUTSIDE_LEAK')
    const st = statSync(insideFile)
    const [canonicalRealRoot, canonicalInsideFile] = [realpathSync.native(realRoot), realpathSync.native(insideFile)]
    const linkRoot = join(base, 'link-root')
    symlinkSync(realRoot, linkRoot)

    const makeLocalEnv = (canonicalPath: BoundedFileReaderEnv<FakeContext>['canonicalPath'], content: string, onOpen?: () => void): BoundedFileReaderEnv<FakeContext> => ({
      id: 'node:local',
      canonicalPath,
      async openBinaryReader() {
        onOpen?.()
        const bytes = enc.encode(content)
        return {
          ok: true,
          value: {
            info: async () => ({ ok: true, value: { kind: 'file', size: st.size, mtimeMs: st.mtimeMs } }),
            read: async () => ({ ok: true, value: bytes }),
            close: async () => {},
          },
        }
      },
    })

    const okEnv = makeLocalEnv(async (p) => ({ ok: true, value: realpathSync.native(p) }), 'SAFE_CONTENT')
    assert.deepEqual(await readFileBounded(okEnv, insideFile, { maxBytes: 1024, withinDir: linkRoot, context: BG_CTX }), { kind: 'content', text: 'SAFE_CONTENT' })

    const swapEnv = makeLocalEnv(
      async (p) => ({ ok: true, value: p === realRoot ? canonicalRealRoot : canonicalInsideFile }),
      'OUTSIDE_LEAK',
      () => { renameSync(subDir, join(base, 'parked-sub')); symlinkSync(outsideDir, subDir) },
    )
    assert.deepEqual(await readFileBounded(swapEnv, insideFile, { maxBytes: 1024, withinDir: realRoot, context: BG_CTX }), { kind: 'refused', failure: { stage: 'outside_dir' } })
  })
})
