/**
 * Unit & filesystem security tests for `builtin:notes` binary assets backend
 * (`packages/plugins/src/notes/assets.ts`):
 * - Strict `assets/...` path validation (rejects outside `assets/`, `..`, leading `/`,
 *   `\`, NUL/control chars, Windows drives, hidden segments, `.md` files);
 * - Filename sanitization (directory strip, unsafe chars, Windows reserved basenames,
 *   empty fallback, `.md` rejection, Unicode preservation) and collision-free allocation
 *   (`-2`, `-3`, ... without overwriting);
 * - POSIX relative Markdown link generation & CommonMark segment percent-encoding;
 * - Magic-byte MIME sniffing (PNG/JPEG/GIF/WebP/AVIF/PDF/MP3/OGG/WAV/MP4/WebM) and
 *   strict XSS/redaction allowlist (SVG/HTML/XML/JS/CSS/text/unknown -> `inlineSafe: false`);
 * - RFC 5987 `Content-Disposition`, `ETag`/`304`, `nosniff`, and forced
 *   `application/octet-stream` attachment headers for downloads and non-inline-safe assets;
 * - Streaming upload reader with upfront `Content-Length` & mid-stream 413 abort;
 * - Symlink containment (`assets/` & Vault roots), atomic no-overwrite `writeVaultAsset`,
 *   `readVaultAsset`, `listVaultAssets`, `importVaultAsset`, `deleteVaultAsset`
 *   (`rejectSymlinkLeaf: true`), and plain-English JSON Schema descriptions.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { withFileLock } from '@helmx/kernel'
import type { HelmxError } from '@helmx/protocol'
import {
  DELETE_ASSET_INPUT_SCHEMA,
  DELETE_ASSET_OUTPUT_SCHEMA,
  IMPORT_ASSET_INPUT_SCHEMA,
  IMPORT_ASSET_OUTPUT_SCHEMA,
  LIST_ASSETS_INPUT_SCHEMA,
  LIST_ASSETS_OUTPUT_SCHEMA,
  NOTES_ASSET_DIR,
  NOTES_MAX_ASSET_BYTES,
  NOTES_MAX_SCAN_ASSETS,
  allocateAssetRelPath,
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  deleteVaultAsset,
  importVaultAsset,
  listVaultAssets,
  normalizeAssetRelPath,
  readAssetUploadStreamWithLimit,
  readVaultAsset,
  sanitizeAssetFilename,
  sniffAssetMime,
  writeVaultAsset,
  type VaultAssetLockDeps,
} from '../src/notes/assets.js'
import { assertRejectsCode, cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

const LOCK_DEPS: VaultAssetLockDeps = {
  withFileLock: (filePath, fn) => withFileLock(filePath, fn),
}

// Minimal valid magic-byte fixtures for MIME sniffing tests.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const GIF89_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
const GIF87_BYTES = new TextEncoder().encode('GIF87a\x01\x00\x01\x00')
const WEBP_BYTES = new TextEncoder().encode('RIFF\x24\x00\x00\x00WEBPVP8 ')
const WAV_BYTES = new TextEncoder().encode('RIFF\x24\x00\x00\x00WAVEfmt ')
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n%binary\n')
const MP3_ID3_BYTES = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
const MP3_FRAME_BYTES = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00])
const OGG_BYTES = new TextEncoder().encode('OggS\x00\x02\x00\x00')
const AVIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x1c, // box size 28
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x61, 0x76, 0x69, 0x66, // major: avif
  0x00, 0x00, 0x00, 0x00, // minor
  0x6d, 0x69, 0x66, 0x31, // compat: mif1
  0x61, 0x76, 0x69, 0x66, // compat: avif
  0x00, 0x00, 0x00, 0x00,
])
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x69, 0x73, 0x6f, 0x6d, // isom
  0x00, 0x00, 0x02, 0x00,
  0x6d, 0x70, 0x34, 0x31, // mp41
  0x00, 0x00, 0x00, 0x00,
])
const WEBM_BYTES = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84,
  0x77, 0x65, 0x62, 0x6d, // "webm"
])
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>')

function assertThrowsValidation(fn: () => unknown, label: string): void {
  assert.throws(
    fn,
    (err: unknown) => {
      const he = err as HelmxError
      return he?.code === 'validation_error' && he?.status === 400
    },
    label,
  )
}

test('constants & normalizeAssetRelPath: enforces strict assets/... POSIX relative paths and rejects escapes, hidden segments, and .md', TIMEOUT, () => {
  assert.equal(NOTES_ASSET_DIR, 'assets')
  assert.equal(NOTES_MAX_ASSET_BYTES, 20 * 1024 * 1024)
  assert.equal(NOTES_MAX_SCAN_ASSETS, 2000)

  assert.equal(normalizeAssetRelPath('assets/2026-12/pic.png'), 'assets/2026-12/pic.png')
  assert.equal(normalizeAssetRelPath('  assets/2026-12/架构图 (1).png  '), 'assets/2026-12/架构图 (1).png')
  assert.equal(normalizeAssetRelPath('assets/file.bin'), 'assets/file.bin')

  const badPaths = [
    '',
    '   ',
    'assets',
    'assets/',
    'Assets/2026-12/pic.png',
    'inbox/2026-12/pic.png',
    'topics/diagram.png',
    'pic.png',
    '/assets/2026-12/pic.png',
    '../assets/2026-12/pic.png',
    'assets/../inbox/note.md',
    'assets/2026-12/../../etc/passwd',
    'assets\\2026-12\\pic.png',
    'C:assets/pic.png',
    'C:/assets/pic.png',
    'assets/2026-12/a\0b.png',
    'assets/2026-12/a\nb.png',
    'assets/.hidden/pic.png',
    'assets/2026-12/.DS_Store',
    'assets/./pic.png',
    'assets//pic.png',
    'assets/2026-12/note.md',
    'assets/2026-12/README.MD',
    'assets/mixed.Md',
  ]
  for (const bad of badPaths) {
    assertThrowsValidation(() => normalizeAssetRelPath(bad), `should reject '${bad}'`)
  }
  assertThrowsValidation(() => normalizeAssetRelPath(null as unknown as string), 'should reject non-string')
})

test('sanitizeAssetFilename & allocateAssetRelPath: sanitizes unsafe names, neutralizes Windows reserved names, rejects .md, and prevents overwrites', TIMEOUT, async (t) => {
  assert.equal(sanitizeAssetFilename('架构图   (1).png'), '架构图 (1).png')
  assert.equal(sanitizeAssetFilename('../../evil/photo.png'), 'photo.png')
  assert.equal(sanitizeAssetFilename('C:\\Users\\alice\\shot.jpg'), 'shot.jpg')
  assert.equal(sanitizeAssetFilename('a<b>c:d"e|f?g*h.png'), 'abcdefgh.png')
  assert.equal(sanitizeAssetFilename('...hidden.png'), 'hidden.png')
  assert.equal(sanitizeAssetFilename('CON.png'), 'file-CON.png')
  assert.equal(sanitizeAssetFilename('nul'), 'file-nul')
  assert.equal(sanitizeAssetFilename('LPT9.tar.gz'), 'file-LPT9.tar.gz')
  assert.equal(sanitizeAssetFilename('com1.txt'), 'file-com1.txt')
  assert.equal(sanitizeAssetFilename(''), 'attachment.bin')
  assert.equal(sanitizeAssetFilename('   '), 'attachment.bin')
  assert.equal(sanitizeAssetFilename('...'), 'attachment.bin')
  assert.equal(sanitizeAssetFilename('///'), 'attachment.bin')
  assert.equal(sanitizeAssetFilename('<>:"|?*'), 'attachment.bin')
  assert.equal(sanitizeAssetFilename('preview.md.png'), 'preview.md.png')

  // Long Chinese filename bounded safely below OS 255-byte filename limit while preserving extension
  const longName = `${'架构设计说明文档'.repeat(20)}.png`
  const bounded = sanitizeAssetFilename(longName)
  assert.ok(bounded.endsWith('.png'), 'bounded filename keeps extension')
  assert.ok(Buffer.byteLength(bounded, 'utf-8') <= 160, 'bounded filename fits UTF-8 budget')

  // Rejects .md uploads
  for (const mdName of ['note.md', 'README.MD', 'dir/note.md', 'note.md.', 'note.md   ', '.md']) {
    assertThrowsValidation(() => sanitizeAssetFilename(mdName), `should reject '${mdName}'`)
  }

  // Collision-free allocation
  const vaultDir = await makeTempDir('helmx-notes-alloc-')
  t.after(async () => {
    await cleanupDir(vaultDir)
  }, TIMEOUT)

  const fixedNow = new Date(2026, 11, 3, 14, 5, 9) // 2026-12-03 14:05:09 local
  const first = await allocateAssetRelPath(vaultDir, 'arch (1).png', fixedNow)
  assert.equal(first, 'assets/2026-12/20261203-140509-arch (1).png')

  // Create file at first slot -> allocates -2
  const firstAbs = path.join(vaultDir, ...first.split('/'))
  await mkdir(path.dirname(firstAbs), { recursive: true })
  await writeFile(firstAbs, PNG_BYTES)

  const second = await allocateAssetRelPath(vaultDir, 'arch (1).png', fixedNow)
  assert.equal(second, 'assets/2026-12/20261203-140509-arch (1)-2.png')

  // Even a dangling symlink at -2 slot is treated as occupied -> allocates -3
  const secondAbs = path.join(vaultDir, ...second.split('/'))
  await symlink('/nonexistent/dangling', secondAbs)
  const third = await allocateAssetRelPath(vaultDir, 'arch (1).png', fixedNow)
  assert.equal(third, 'assets/2026-12/20261203-140509-arch (1)-3.png')
})

test('buildRelativeAssetMarkdownLink: computes exact POSIX relative paths and CommonMark-encodes spaces/parens/#/question/percent', TIMEOUT, () => {
  assert.equal(
    computeRelativeAssetPath('inbox/2026-12/note.md', 'assets/2026-12/pic.png'),
    '../../assets/2026-12/pic.png',
  )
  assert.equal(
    computeRelativeAssetPath('topics/arch.md', 'assets/2026-12/pic.png'),
    '../assets/2026-12/pic.png',
  )
  assert.equal(
    computeRelativeAssetPath('readme.md', 'assets/2026-12/pic.png'),
    'assets/2026-12/pic.png',
  )

  const trickyPath = 'assets/2026-12/arch (1) #2?100%.png'
  const encodedRel = computeRelativeAssetPath('inbox/2026-12/note.md', trickyPath)
  assert.equal(encodedRel, '../../assets/2026-12/arch%20%281%29%20%232%3F100%25.png')
  assert.equal(decodeURIComponent(encodedRel), `../../${trickyPath}`)

  assert.equal(
    buildRelativeAssetMarkdownLink('inbox/2026-12/note.md', 'assets/2026-12/arch (1).png', 'arch [v1].png', true),
    '![arch \\[v1\\].png](../../assets/2026-12/arch%20%281%29.png)',
  )
  assert.equal(
    buildRelativeAssetMarkdownLink('topics/spec.md', 'assets/2026-12/report (final).pdf', 'Q4 [report].pdf', false),
    '[Q4 \\[report\\].pdf](../assets/2026-12/report%20%28final%29.pdf)',
  )
  // Readable Chinese segments stay readable while unsafe characters encode cleanly
  const zhLink = buildRelativeAssetMarkdownLink('inbox/2026-12/note.md', 'assets/2026-12/架构图 (1).png', '架构图 (1).png', true)
  assert.equal(zhLink, '![架构图 (1).png](../../assets/2026-12/架构图%20%281%29.png)')
  assert.equal(decodeURIComponent('../../assets/2026-12/架构图%20%281%29.png'), '../../assets/2026-12/架构图 (1).png')
})

test('sniffAssetMime: detects magic bytes across media formats and strictly marks SVG/HTML/XML/JS/CSS/text/unknown as inlineSafe=false', TIMEOUT, () => {
  // Magic-byte detections work even with generic .bin extension
  assert.deepEqual(sniffAssetMime(PNG_BYTES, 'mystery.bin'), { mime: 'image/png', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(JPEG_BYTES, 'mystery.bin'), { mime: 'image/jpeg', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(GIF89_BYTES, 'anim.bin'), { mime: 'image/gif', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(GIF87_BYTES, 'anim.bin'), { mime: 'image/gif', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(WEBP_BYTES, 'shot.bin'), { mime: 'image/webp', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(AVIF_BYTES, 'photo.bin'), { mime: 'image/avif', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(PDF_BYTES, 'doc.bin'), { mime: 'application/pdf', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(MP3_ID3_BYTES, 'track.bin'), { mime: 'audio/mpeg', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(MP3_FRAME_BYTES, 'raw.mp3'), { mime: 'audio/mpeg', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(OGG_BYTES, 'voice.ogg'), { mime: 'audio/ogg', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(OGG_BYTES, 'clip.ogv'), { mime: 'video/ogg', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(WAV_BYTES, 'sound.bin'), { mime: 'audio/wav', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(MP4_BYTES, 'video.bin'), { mime: 'video/mp4', inlineSafe: true })
  assert.deepEqual(sniffAssetMime(WEBM_BYTES, 'video.bin'), { mime: 'video/webm', inlineSafe: true })

  // XSS & kernel redaction guard: SVG/HTML/XML/JS/CSS/text/unknown MUST NEVER be inlineSafe
  assert.deepEqual(sniffAssetMime(SVG_BYTES, 'diagram.svg'), { mime: 'image/svg+xml', inlineSafe: false })
  assert.deepEqual(sniffAssetMime(SVG_BYTES, 'disguised.png'), { mime: 'image/svg+xml', inlineSafe: false })
  assert.deepEqual(
    sniffAssetMime(new TextEncoder().encode('<?xml version="1.0"?><svg></svg>'), 'xml-svg.png'),
    { mime: 'image/svg+xml', inlineSafe: false },
  )
  assert.deepEqual(sniffAssetMime(HTML_BYTES, 'index.html'), { mime: 'text/html', inlineSafe: false })
  assert.deepEqual(sniffAssetMime(HTML_BYTES, 'disguised.jpg'), { mime: 'text/html', inlineSafe: false })
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('<?xml version="1.0"?><a/>'), 'data.xml'), {
    mime: 'application/xml',
    inlineSafe: false,
  })
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('console.log(1)'), 'app.js'), {
    mime: 'text/javascript',
    inlineSafe: false,
  })
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('body { color: red }'), 'style.css'), {
    mime: 'text/css',
    inlineSafe: false,
  })
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('a,b\n1,2\n'), 'table.csv'), {
    mime: 'text/csv',
    inlineSafe: false,
  })
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('hello'), 'notes.txt'), {
    mime: 'text/plain',
    inlineSafe: false,
  })
  // Spoofed extension with non-PNG bytes never gets inlineSafe=true
  assert.deepEqual(sniffAssetMime(new TextEncoder().encode('not actually a png'), 'fake.png'), {
    mime: 'application/octet-stream',
    inlineSafe: false,
  })
})

test('buildAssetContentDisposition & buildAssetDownloadResponse: handles Unicode RFC 5987, ETag/304, nosniff, and forces octet-stream attachment for SVG/CSV/download', TIMEOUT, async () => {
  // Unicode filename never crashes Node Headers
  const zhDisp = buildAssetContentDisposition('架构图 (2026) "v1"\r\n.png', false)
  assert.ok(/^attachment; filename="[^"]+"; filename\*=UTF-8''/.test(zhDisp))
  const testHeaders = new Headers({ 'content-disposition': zhDisp })
  assert.equal(testHeaders.get('content-disposition'), zhDisp)
  assert.ok(!zhDisp.includes('\r') && !zhDisp.includes('\n'), 'CRLF stripped')

  const pngAsset = {
    path: 'assets/2026-12/20261203-140509-架构图.png',
    name: '20261203-140509-架构图.png',
    bytes: PNG_BYTES,
    mime: 'image/png',
    inlineSafe: true,
    size: PNG_BYTES.byteLength,
    sha256: 'abc123',
    modifiedAt: 1700000000000,
  }

  // Inline raster image
  const inlineRes = buildAssetDownloadResponse(pngAsset)
  assert.equal(inlineRes.status, 200)
  assert.equal(inlineRes.headers.get('content-type'), 'image/png')
  assert.match(inlineRes.headers.get('content-disposition') ?? '', /^inline;/)
  assert.equal(inlineRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(inlineRes.headers.get('cache-control'), 'private, no-cache')
  assert.equal(inlineRes.headers.get('etag'), '"abc123"')
  assert.equal(inlineRes.headers.get('content-length'), String(PNG_BYTES.byteLength))
  assert.deepEqual(new Uint8Array(await inlineRes.arrayBuffer()), PNG_BYTES)

  // Explicit download=true forces octet-stream attachment even for PNG
  const dlRes = buildAssetDownloadResponse(pngAsset, { download: true })
  assert.equal(dlRes.status, 200)
  assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/)

  // ETag / If-None-Match 304 checks (exact, weak, list, wildcard, mismatch)
  for (const inm of ['"abc123"', 'W/"abc123"', '"other", "abc123"', '*']) {
    const notMod = buildAssetDownloadResponse(pngAsset, { ifNoneMatch: inm })
    assert.equal(notMod.status, 304, `If-None-Match=${inm} returns 304`)
    assert.equal(notMod.headers.get('etag'), '"abc123"')
    assert.equal(notMod.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(notMod.headers.get('cache-control'), 'private, no-cache')
    assert.equal((await notMod.arrayBuffer()).byteLength, 0)
  }
  assert.equal(buildAssetDownloadResponse(pngAsset, { ifNoneMatch: '"different"' }).status, 200)

  // SVG and non-UTF8 GBK CSV ALWAYS force application/octet-stream + attachment (even when download=false)
  const svgRes = buildAssetDownloadResponse(
    {
      path: 'assets/2026-12/20261203-140509-diagram.svg',
      name: '20261203-140509-diagram.svg',
      bytes: SVG_BYTES,
      mime: 'image/svg+xml',
      inlineSafe: false,
      size: SVG_BYTES.byteLength,
      sha256: 'svgsha',
      modifiedAt: 1700000000000,
    },
    { download: false },
  )
  assert.equal(svgRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(svgRes.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')

  const gbkCsvBytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x32, 0x33, 0x0a])
  const csvRes = buildAssetDownloadResponse({
    path: 'assets/2026-12/20261203-140509-报表.csv',
    name: '20261203-140509-报表.csv',
    bytes: gbkCsvBytes,
    mime: 'text/csv',
    inlineSafe: false,
    size: gbkCsvBytes.byteLength,
    sha256: 'csvsha',
    modifiedAt: 1700000000000,
  })
  assert.equal(csvRes.headers.get('content-type'), 'application/octet-stream')
  assert.equal(csvRes.headers.get('content-length'), String(gbkCsvBytes.byteLength))
  assert.deepEqual(new Uint8Array(await csvRes.arrayBuffer()), gbkCsvBytes)
})

test('readAssetUploadStreamWithLimit: streams chunks, fast-rejects Content-Length > limit, and aborts stream immediately on overflow', TIMEOUT, async () => {
  // Normal multi-chunk stream
  const okStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(PNG_BYTES.slice(0, 4))
      controller.enqueue(PNG_BYTES.slice(4))
      controller.close()
    },
  })
  const okReq = new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: okStream,
    duplex: 'half',
  } as RequestInit)
  const received = await readAssetUploadStreamWithLimit(okReq, 1024)
  assert.deepEqual(received, PNG_BYTES)

  // Upfront Content-Length fast-reject (never pulls from body stream)
  let pulledOnHeaderReject = 0
  const unpulledStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulledOnHeaderReject += 1
      controller.enqueue(new Uint8Array(10))
    },
  })
  const headerTooBigReq = new Request('http://localhost/upload', {
    method: 'POST',
    headers: { 'content-length': String(NOTES_MAX_ASSET_BYTES + 1) },
    body: unpulledStream,
    duplex: 'half',
  } as RequestInit)
  await assertRejectsCode(() => readAssetUploadStreamWithLimit(headerTooBigReq), 'notes_asset_too_large', 413)
  assert.equal(pulledOnHeaderReject, 0, 'Content-Length fast-reject must not consume stream')

  // Mid-stream overflow without Content-Length aborts immediately against real 20 MiB default limit
  let chunksPulled = 0
  let streamCancelled = false
  const oneMiB = new Uint8Array(1024 * 1024)
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1
      controller.enqueue(oneMiB)
    },
    cancel() {
      streamCancelled = true
    },
  })
  const hugeReq = new Request('http://localhost/upload', {
    method: 'POST',
    body: hugeStream,
    duplex: 'half',
  } as RequestInit)
  await assertRejectsCode(() => readAssetUploadStreamWithLimit(hugeReq), 'notes_asset_too_large', 413)
  assert.equal(streamCancelled, true, 'stream must be cancelled immediately on overflow')
  assert.ok(chunksPulled <= 22, `stream must abort right after 20 MiB (pulled ${chunksPulled} chunks)`)

  // Null body -> empty Uint8Array
  const emptyReq = new Request('http://localhost/upload', { method: 'POST' })
  const emptyBytes = await readAssetUploadStreamWithLimit(emptyReq)
  assert.equal(emptyBytes.byteLength, 0)
})

test('Vault asset lifecycle: write, read, list, import, delete, concurrency no-overwrite, and symlink containment attacks', TIMEOUT, async (t) => {
  const vaultDir = await makeTempDir('helmx-notes-vault-')
  const outsideDir = await makeTempDir('helmx-notes-outside-')
  t.after(async () => {
    await cleanupDir(vaultDir)
    await cleanupDir(outsideDir)
  }, TIMEOUT)

  const fixedNow = new Date(2026, 11, 3, 9, 30, 0)

  // 1. writeVaultAsset (PNG with notePath -> image Markdown link)
  const savedPng = await writeVaultAsset(
    vaultDir,
    {
      filename: 'arch (1).png',
      bytes: PNG_BYTES,
      notePath: 'inbox/2026-12/meeting.md',
      now: fixedNow,
    },
    LOCK_DEPS,
  )
  assert.equal(savedPng.path, 'assets/2026-12/20261203-093000-arch (1).png')
  assert.equal(savedPng.name, '20261203-093000-arch (1).png')
  assert.equal(savedPng.mime, 'image/png')
  assert.equal(savedPng.inlineSafe, true)
  assert.equal(savedPng.size, PNG_BYTES.byteLength)
  assert.equal(savedPng.relativePath, '../../assets/2026-12/20261203-093000-arch%20%281%29.png')
  assert.equal(
    savedPng.markdownLink,
    '![arch (1).png](../../assets/2026-12/20261203-093000-arch%20%281%29.png)',
  )

  // 2. writeVaultAsset (SVG with notePath -> non-image [link], never ![image])
  const savedSvg = await writeVaultAsset(
    vaultDir,
    {
      filename: 'diagram.svg',
      bytes: SVG_BYTES,
      notePath: 'topics/arch.md',
      now: fixedNow,
    },
    LOCK_DEPS,
  )
  assert.equal(savedSvg.mime, 'image/svg+xml')
  assert.equal(savedSvg.inlineSafe, false)
  assert.equal(
    savedSvg.markdownLink,
    '[diagram.svg](../assets/2026-12/20261203-093000-diagram.svg)',
  )

  // 3. Concurrent writes with identical filename & timestamp NEVER overwrite each other
  const pngA = new Uint8Array([...PNG_BYTES, 0xaa])
  const pngB = new Uint8Array([...PNG_BYTES, 0xbb])
  const [resA, resB] = await Promise.all([
    writeVaultAsset(vaultDir, { filename: 'arch (1).png', bytes: pngA, now: fixedNow }, LOCK_DEPS),
    writeVaultAsset(vaultDir, { filename: 'arch (1).png', bytes: pngB, now: fixedNow }, LOCK_DEPS),
  ])
  assert.notEqual(resA.path, resB.path)
  assert.deepEqual(
    [resA.path, resB.path].sort(),
    [
      'assets/2026-12/20261203-093000-arch (1)-2.png',
      'assets/2026-12/20261203-093000-arch (1)-3.png',
    ],
  )
  const readOriginal = await readVaultAsset(vaultDir, savedPng.path)
  assert.deepEqual(readOriginal.bytes, PNG_BYTES, 'original slot must remain untouched')
  const readA = await readVaultAsset(vaultDir, resA.path)
  const readB = await readVaultAsset(vaultDir, resB.path)
  assert.deepEqual(readA.bytes, pngA)
  assert.deepEqual(readB.bytes, pngB)

  // 4. importVaultAsset from external local regular file
  const externalPdf = path.join(outsideDir, 'spec (final).pdf')
  await writeFile(externalPdf, PDF_BYTES)
  const imported = await importVaultAsset(
    vaultDir,
    {
      sourcePath: externalPdf,
      notePath: 'projects/plan.md',
      now: new Date(2026, 11, 3, 10, 0, 0),
    },
    LOCK_DEPS,
  )
  assert.equal(imported.mime, 'application/pdf')
  assert.equal(imported.inlineSafe, true)
  assert.equal(
    imported.markdownLink,
    '[spec (final).pdf](../assets/2026-12/20261203-100000-spec%20%28final%29.pdf)',
  )

  // importVaultAsset validation errors
  await assertRejectsCode(
    () => importVaultAsset(vaultDir, { sourcePath: 'relative/file.png' }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAsset(vaultDir, { sourcePath: outsideDir }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAsset(vaultDir, { sourcePath: path.join(outsideDir, 'missing.png') }, LOCK_DEPS),
    'not_found',
    404,
  )
  const externalMd = path.join(outsideDir, 'notes.md')
  await writeFile(externalMd, '# Markdown')
  await assertRejectsCode(
    () => importVaultAsset(vaultDir, { sourcePath: externalMd }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAsset(vaultDir, { sourcePath: externalPdf, filename: 'renamed.md' }, LOCK_DEPS),
    'validation_error',
    400,
  )

  // 5. Security: place hidden files, .md file inside assets/, and escaping symlinks
  const hiddenFile = path.join(vaultDir, 'assets', '2026-12', '.secret.png')
  await writeFile(hiddenFile, PNG_BYTES)
  const strayMd = path.join(vaultDir, 'assets', '2026-12', 'stray.md')
  await writeFile(strayMd, '# stray')

  const outsideSecret = path.join(outsideDir, 'secret.png')
  await writeFile(outsideSecret, PNG_BYTES)
  const escapeLink = path.join(vaultDir, 'assets', '2026-12', 'escape.png')
  await symlink(outsideSecret, escapeLink)

  const inboxDir = path.join(vaultDir, 'inbox')
  await mkdir(inboxDir, { recursive: true })
  const siblingNote = path.join(inboxDir, 'private.txt')
  await writeFile(siblingNote, 'private sibling content')
  const siblingEscapeLink = path.join(vaultDir, 'assets', '2026-12', 'sibling-escape.txt')
  await symlink(siblingNote, siblingEscapeLink)

  const internalLink = path.join(vaultDir, 'assets', '2026-12', 'internal-link.png')
  await symlink(path.join(vaultDir, ...savedPng.path.split('/')), internalLink)

  // Adjust mtime so newest-first ordering is deterministic (clearly newer than current wall clock)
  const olderTime = new Date(2026, 0, 1)
  const newerTime = new Date(Date.now() + 60_000)
  await utimes(path.join(vaultDir, ...savedPng.path.split('/')), olderTime, olderTime)
  await utimes(path.join(vaultDir, ...imported.path.split('/')), newerTime, newerTime)

  const listed = await listVaultAssets(vaultDir)
  const listedPaths = listed.map((item) => item.path)
  assert.equal(listed[0]?.path, imported.path, 'newest asset appears first')
  assert.ok(listedPaths.includes(savedPng.path))
  assert.ok(listedPaths.includes(savedSvg.path))
  assert.ok(!listedPaths.some((p) => p.includes('.secret.png')), 'hidden file excluded')
  assert.ok(!listedPaths.some((p) => p.endsWith('.md')), '.md file excluded')
  assert.ok(!listedPaths.some((p) => p.includes('escape.png')), 'outside symlink excluded')
  assert.ok(!listedPaths.some((p) => p.includes('sibling-escape.txt')), 'sibling-folder symlink excluded')

  // Aborted list returns empty array cleanly
  const abortController = new AbortController()
  abortController.abort()
  assert.deepEqual(await listVaultAssets(vaultDir, { signal: abortController.signal }), [])

  // Symlink escape reads blocked with 403 notes_path_escape
  await assertRejectsCode(() => readVaultAsset(vaultDir, 'assets/2026-12/escape.png'), 'notes_path_escape', 403)
  await assertRejectsCode(
    () => readVaultAsset(vaultDir, 'assets/2026-12/sibling-escape.txt'),
    'notes_path_escape',
    403,
  )
  await assertRejectsCode(() => readVaultAsset(vaultDir, 'inbox/private.txt'), 'validation_error', 400)

  // Symlink directory escape on write blocked with 403 notes_path_escape
  const evilMonthDir = path.join(vaultDir, 'assets', '2027-01')
  await symlink(outsideDir, evilMonthDir)
  await assertRejectsCode(
    () =>
      writeVaultAsset(
        vaultDir,
        { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2027, 0, 15, 12, 0, 0) },
        LOCK_DEPS,
      ),
    'notes_path_escape',
    403,
  )

  // 6. deleteVaultAsset: rejects symlink leaves (even internal!), deletes real asset
  await assertRejectsCode(
    () => deleteVaultAsset(vaultDir, 'assets/2026-12/escape.png', LOCK_DEPS),
    'notes_path_escape',
    403,
  )
  await assertRejectsCode(
    () => deleteVaultAsset(vaultDir, 'assets/2026-12/internal-link.png', LOCK_DEPS),
    'notes_path_escape',
    403,
  )
  assert.equal(existsSync(outsideSecret), true, 'outside symlink target untouched')
  assert.equal(existsSync(path.join(vaultDir, ...savedPng.path.split('/'))), true, 'internal symlink target untouched')

  const deleted = await deleteVaultAsset(vaultDir, savedSvg.path, LOCK_DEPS)
  assert.deepEqual(deleted, { path: savedSvg.path, deleted: true })
  assert.equal(existsSync(path.join(vaultDir, ...savedSvg.path.split('/'))), false)
  assert.equal((await readFile(path.join(vaultDir, ...savedPng.path.split('/')))).byteLength, PNG_BYTES.byteLength)

  await assertRejectsCode(() => deleteVaultAsset(vaultDir, savedSvg.path, LOCK_DEPS), 'not_found', 404)
})

test('JSON Schemas: all asset action schemas contain strictly plain English descriptions (zero Han characters)', TIMEOUT, () => {
  const HAN_RE = /[\u4e00-\u9fff]/
  let descriptionCount = 0

  const walk = (node: unknown, pathLabel: string): void => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pathLabel}[${index}]`))
      return
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'description') {
        descriptionCount += 1
        assert.equal(typeof value, 'string', `${pathLabel}.description must be a string`)
        assert.ok((value as string).trim().length > 0, `${pathLabel}.description must be non-empty`)
        assert.equal(
          HAN_RE.test(value as string),
          false,
          `${pathLabel}.description must be plain English: "${value as string}"`,
        )
      } else {
        walk(value, `${pathLabel}.${key}`)
      }
    }
  }

  for (const [name, schema] of Object.entries({
    LIST_ASSETS_INPUT_SCHEMA,
    LIST_ASSETS_OUTPUT_SCHEMA,
    IMPORT_ASSET_INPUT_SCHEMA,
    IMPORT_ASSET_OUTPUT_SCHEMA,
    DELETE_ASSET_INPUT_SCHEMA,
    DELETE_ASSET_OUTPUT_SCHEMA,
  })) {
    walk(schema, name)
  }

  assert.ok(descriptionCount >= 15, `expected rich English schema descriptions, found ${descriptionCount}`)
})
