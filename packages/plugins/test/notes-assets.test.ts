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
 * - Cross-node `*WithFs` lifecycle (write / stream-read / list / import / delete) over the real
 *   `@helmx/envfabric` execution port: symlink-leaf rejection, hidden / `.md` / escaping-symlink
 *   exclusion, reference protection (`409 notes_asset_in_use`), orphan cleanup, and plain-English
 *   JSON Schema descriptions.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { createEnvFabric } from '@helmx/envfabric'
import type { HelmxError, ScopedNodeFs } from '@helmx/protocol'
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
  buildAssetContentDisposition,
  buildAssetDownloadResponse,
  buildRelativeAssetMarkdownLink,
  computeRelativeAssetPath,
  deleteVaultAssetWithinVaultLockWithFs,
  deleteVaultAssetWithFs,
  importVaultAssetWithFs,
  listVaultAssetsWithFs,
  normalizeAssetRelPath,
  openVaultAssetStreamWithFs,
  queryVaultAssetsWithFs,
  readAssetUploadStreamWithLimit,
  sanitizeAssetFilename,
  sniffAssetMime,
  writeVaultAssetWithFs,
  type ScanNodeTreeFn,
  type VaultAssetFsLockDeps,
} from '../src/notes/assets.js'
import { extractNoteAssetReferences } from '../src/notes/asset-refs.js'
import { NOTES_MAX_FILE_BYTES } from '../src/notes/contracts.js'
import {
  encodeMarkdownLinkPath,
  escapeMarkdownLinkLabel,
  resolveRelativeHrefPath,
  stripMarkdownDestinationTitle,
} from '../src/notes/text-primitives.js'
import {
  deleteVaultNoteWithFs,
  scanVaultAssetReferencesWithFs,
  type DeleteVaultNoteWithFsDeps,
} from '../src/notes/vault.js'
import {
  VaultAssetBlobCache,
  extractAllNoteAssetPaths,
  removeAssetReferencesFromMarkdown,
} from '../src/notes/client/asset-cache.ts'
import {
  assertRejectsCode,
  cleanupDir,
  makeTempDir,
  sameRealPath,
} from './helpers/plugin-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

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

/**
 * Real `@helmx/envfabric` execution port for the `*WithFs` asset tests: the same
 * `scopedFs` / `scanTree` / `withTargetLock` objects `ctx.host` wires into the plugin.
 */
async function openFsHost(t: TestContext): Promise<{
  fsFor: (rootPath: string) => ScopedNodeFs
  scanNodeTree: ScanNodeTreeFn
  withTargetLock: VaultAssetFsLockDeps['withTargetLock']
  lockDeps: (signal?: AbortSignal) => VaultAssetFsLockDeps
}> {
  const fabric = createEnvFabric({})
  t.after(async () => {
    await fabric.dispose()
  }, TIMEOUT)
  const execution = fabric.execution
  const withTargetLock: VaultAssetFsLockDeps['withTargetLock'] = (target, fn, opts) =>
    execution.withTargetLock(target, fn, opts)
  return {
    fsFor: (rootPath) => execution.scopedFs({ nodeId: 'local', rootPath }),
    scanNodeTree: (nodeId, rootPath, opts, signal) => execution.scanTree(nodeId, rootPath, opts, signal),
    withTargetLock,
    lockDeps: (signal) => ({
      withTargetLock,
      ...(signal !== undefined ? { signal } : {}),
    }),
  }
}

/** Stream-read a Vault asset through the production `openVaultAssetStreamWithFs` path and return its bytes + metadata. */
async function streamReadAsset(
  fs: ScopedNodeFs,
  relPath: string,
  options: { allowAnyVaultFolder?: boolean } = {},
): Promise<{ bytes: Uint8Array; mime: string; inlineSafe: boolean; size: number }> {
  const { streamRes } = await openVaultAssetStreamWithFs(fs, relPath, options)
  const bytes = new Uint8Array(await new Response(streamRes.stream).arrayBuffer())
  return { bytes, mime: streamRes.mimeType, inlineSafe: streamRes.inlineSafe, size: streamRes.size }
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

test('sanitizeAssetFilename: sanitizes unsafe names, neutralizes Windows reserved names, rejects .md, and bounds long names', TIMEOUT, () => {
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
})

test('writeVaultAssetWithFs allocates collision-free assets/YYYY-MM slots (regular occupants advance the suffix) and fail-closes with 403 on a dangling-symlink slot (intentional contract)', TIMEOUT, async (t) => {
  const host = await openFsHost(t)
  const vaultDir = await makeTempDir('helmx-notes-alloc-')
  t.after(async () => {
    await cleanupDir(vaultDir)
  }, TIMEOUT)
  const fs = host.fsFor(vaultDir)
  const LOCK_DEPS = host.lockDeps()
  const fixedNow = new Date(2026, 11, 3, 14, 5, 9) // 2026-12-03 14:05:09 local

  const first = await writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: PNG_BYTES, now: fixedNow }, LOCK_DEPS)
  assert.equal(first.path, 'assets/2026-12/20261203-140509-arch (1).png')

  // Same filename + timestamp -> next free slot (-2), original bytes untouched.
  const second = await writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: JPEG_BYTES, now: fixedNow }, LOCK_DEPS)
  assert.equal(second.path, 'assets/2026-12/20261203-140509-arch (1)-2.png')
  assert.deepEqual((await streamReadAsset(fs, first.path)).bytes, PNG_BYTES)

  // A dangling symlink planted at the -3 slot is never followed: ScopedNodeFs refuses the
  // non-canonical slot with 403 notes_path_escape instead of writing through it.
  // INTENTIONAL CONTRACT CHANGE vs. the removed local-only `allocateAssetRelPath`, which treated a
  // dangling symlink as merely "occupied" and silently advanced to `-4`. The cross-node path
  // fail-closes (an unresolvable slot is suspicious, not skipped): a successful stat marks a slot
  // as occupied; a dangling symlink returns path_escape. Deliberately accepted as the cross-node
  // contract, not an equivalent restatement of the old local behaviour.
  await symlink('/nonexistent/dangling', path.join(vaultDir, 'assets', '2026-12', '20261203-140509-arch (1)-3.png'))
  await assertRejectsCode(
    () => writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: GIF89_BYTES, now: fixedNow }, LOCK_DEPS),
    'notes_path_escape',
    403,
  )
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

test('Vault asset lifecycle via ScopedNodeFs: write, stream-read, list, import, delete, collision no-overwrite, and symlink containment attacks', TIMEOUT, async (t) => {
  const host = await openFsHost(t)
  const vaultDir = await makeTempDir('helmx-notes-vault-')
  const outsideDir = await makeTempDir('helmx-notes-outside-')
  t.after(async () => {
    await cleanupDir(vaultDir)
    await cleanupDir(outsideDir)
  }, TIMEOUT)
  const fs = host.fsFor(vaultDir)
  const LOCK_DEPS = host.lockDeps()

  const fixedNow = new Date(2026, 11, 3, 9, 30, 0)

  // 1. writeVaultAssetWithFs (PNG with notePath -> image Markdown link)
  const savedPng = await writeVaultAssetWithFs(
    fs,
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

  // 2. writeVaultAssetWithFs (SVG with notePath -> non-image [link], never ![image])
  const savedSvg = await writeVaultAssetWithFs(
    fs,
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

  // 3. Concurrent writes with identical filename & timestamp NEVER overwrite each other:
  //    the month-folder target lock serializes allocation, so slots -2 and -3 are claimed exactly once.
  //    Scope: this guarantee is Hub-local (same `withTargetLock` mutex). `writeBinary` publishes with a
  //    replace-style tmp+rename, so exclusivity against writers outside this Hub is not provided by the
  //    port (pre-existing at baseline; tracked as a P2 audit finding, not a regression of the cleanup).
  const pngA = new Uint8Array([...PNG_BYTES, 0xaa])
  const pngB = new Uint8Array([...PNG_BYTES, 0xbb])
  const [resA, resB] = await Promise.all([
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngA, now: fixedNow }, LOCK_DEPS),
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngB, now: fixedNow }, LOCK_DEPS),
  ])
  assert.notEqual(resA.path, resB.path)
  assert.deepEqual(
    [resA.path, resB.path].sort(),
    [
      'assets/2026-12/20261203-093000-arch (1)-2.png',
      'assets/2026-12/20261203-093000-arch (1)-3.png',
    ],
  )
  const readOriginal = await streamReadAsset(fs, savedPng.path)
  assert.deepEqual(readOriginal.bytes, PNG_BYTES, 'original slot must remain untouched')
  assert.equal(readOriginal.mime, 'image/png')
  assert.equal(readOriginal.inlineSafe, true)
  const readA = await streamReadAsset(fs, resA.path)
  const readB = await streamReadAsset(fs, resB.path)
  assert.deepEqual(readA.bytes, pngA)
  assert.deepEqual(readB.bytes, pngB)

  // 4. importVaultAssetWithFs from external local regular file
  const externalPdf = path.join(outsideDir, 'spec (final).pdf')
  await writeFile(externalPdf, PDF_BYTES)
  const imported = await importVaultAssetWithFs(
    fs,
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

  // importVaultAssetWithFs validation errors
  await assertRejectsCode(
    () => importVaultAssetWithFs(fs, { sourcePath: 'relative/file.png' }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAssetWithFs(fs, { sourcePath: outsideDir }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAssetWithFs(fs, { sourcePath: path.join(outsideDir, 'missing.png') }, LOCK_DEPS),
    'not_found',
    404,
  )
  const externalMd = path.join(outsideDir, 'notes.md')
  await writeFile(externalMd, '# Markdown')
  await assertRejectsCode(
    () => importVaultAssetWithFs(fs, { sourcePath: externalMd }, LOCK_DEPS),
    'validation_error',
    400,
  )
  await assertRejectsCode(
    () => importVaultAssetWithFs(fs, { sourcePath: externalPdf, filename: 'renamed.md' }, LOCK_DEPS),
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

  const listed = await listVaultAssetsWithFs(fs, host.scanNodeTree)
  const listedPaths = listed.map((item) => item.path)
  assert.equal(listed[0]?.path, imported.path, 'newest asset appears first')
  assert.ok(listedPaths.includes(savedPng.path))
  assert.ok(listedPaths.includes(savedSvg.path))
  assert.ok(!listedPaths.some((p) => p.includes('.secret.png')), 'hidden file excluded')
  assert.ok(!listedPaths.some((p) => p.endsWith('.md')), '.md file excluded')
  assert.ok(!listedPaths.some((p) => p.includes('escape.png')), 'outside symlink excluded')
  assert.ok(!listedPaths.some((p) => p.includes('sibling-escape.txt')), 'sibling-folder symlink excluded')
  const listedSvg = listed.find((item) => item.path === savedSvg.path)!
  assert.equal(listedSvg.mime, 'image/svg+xml')
  assert.equal(listedSvg.inlineSafe, false)

  // Aborted list returns empty array cleanly
  const abortController = new AbortController()
  abortController.abort()
  assert.deepEqual(await listVaultAssetsWithFs(fs, host.scanNodeTree, { signal: abortController.signal }), [])

  // Symlink leaf reads (escaping or not) are blocked by ScopedNodeFs with 403 notes_path_escape
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'assets/2026-12/escape.png'), 'notes_path_escape', 403)
  await assertRejectsCode(
    () => openVaultAssetStreamWithFs(fs, 'assets/2026-12/sibling-escape.txt'),
    'notes_path_escape',
    403,
  )
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'assets/2026-12/internal-link.png'), 'notes_path_escape', 403)
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'inbox/private.txt'), 'validation_error', 400)
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'assets/2026-12/missing.png'), 'not_found', 404)

  // Symlink directory escape on write blocked with 403 notes_path_escape
  const evilMonthDir = path.join(vaultDir, 'assets', '2027-01')
  await symlink(outsideDir, evilMonthDir)
  await assertRejectsCode(
    () =>
      writeVaultAssetWithFs(
        fs,
        { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2027, 0, 15, 12, 0, 0) },
        LOCK_DEPS,
      ),
    'notes_path_escape',
    403,
  )

  // 6. deleteVaultAssetWithFs: rejects symlink leaves (even internal!), deletes real asset
  await assertRejectsCode(
    () => deleteVaultAssetWithFs(fs, 'assets/2026-12/escape.png', LOCK_DEPS),
    'notes_path_escape',
    403,
  )
  await assertRejectsCode(
    () => deleteVaultAssetWithFs(fs, 'assets/2026-12/internal-link.png', LOCK_DEPS),
    'notes_path_escape',
    403,
  )
  assert.equal(existsSync(outsideSecret), true, 'outside symlink target untouched')
  assert.equal(existsSync(path.join(vaultDir, ...savedPng.path.split('/'))), true, 'internal symlink target untouched')

  const deleted = await deleteVaultAssetWithFs(fs, savedSvg.path, LOCK_DEPS)
  assert.deepEqual(deleted, { path: savedSvg.path, deleted: true })
  assert.equal(existsSync(path.join(vaultDir, ...savedSvg.path.split('/'))), false)
  assert.equal((await readFile(path.join(vaultDir, ...savedPng.path.split('/')))).byteLength, PNG_BYTES.byteLength)

  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, savedSvg.path, LOCK_DEPS), 'not_found', 404)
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

test('asset-refs & client parity: extracts inline, image, reference-def, and HTML refs cleanly while removing targets losslessly', TIMEOUT, () => {
  const notePath = 'topics/guide.md'
  const markdown = [
    '# Guide',
    '',
    'Inline ![Diagram](../assets/2026-12/diag.png) and [Spec](../assets/2026-12/spec%20%281%29.pdf).',
    '',
    'Ref [ref-doc] and <img src="../assets/2026-12/html-shot.png" alt="shot">',
    '',
    'See also [Read PDF](../assets/2026-12/download.zip) inside <a href="../assets/2026-12/archive.tar">tar</a>.',
    '',
    '```markdown',
    '![Ignored Code](../assets/2026-12/in-fence.png)',
    '[ref-code]: ../assets/2026-12/in-fence-ref.png',
    '```',
    '',
    'And inline code `![IgnoredInline](../assets/2026-12/in-code.png)` is ignored.',
    '',
    '[ref-doc]: ../assets/2026-12/ref-target.png',
  ].join('\n')

  const backendRefs = extractNoteAssetReferences(notePath, markdown)
  const expectedPaths = [
    'assets/2026-12/diag.png',
    'assets/2026-12/spec (1).pdf',
    'assets/2026-12/html-shot.png',
    'assets/2026-12/download.zip',
    'assets/2026-12/archive.tar',
    'assets/2026-12/ref-target.png',
  ]
  assert.deepEqual(
    backendRefs.map((r) => r.assetPath),
    expectedPaths,
  )
  assert.deepEqual(
    extractAllNoteAssetPaths(notePath, markdown),
    expectedPaths,
    'client extractAllNoteAssetPaths matches backend asset-refs extractor',
  )

  const removedDiag = removeAssetReferencesFromMarkdown(notePath, markdown, 'assets/2026-12/diag.png')
  assert.equal(removedDiag.removedCount, 1)
  assert.equal(removedDiag.markdown.includes('diag.png'), false)
  assert.ok(removedDiag.markdown.includes('spec%20%281%29.pdf'))

  const removedRef = removeAssetReferencesFromMarkdown(
    notePath,
    removedDiag.markdown,
    'assets/2026-12/ref-target.png',
  )
  assert.equal(removedRef.removedCount, 1)
  assert.equal(removedRef.markdown.includes('[ref-doc]:'), false)
  assert.ok(removedRef.markdown.includes('![Ignored Code](../assets/2026-12/in-fence.png)'))

  // Mid-line collapse cleanly avoids double spaces
  const midLine = removeAssetReferencesFromMarkdown(
    notePath,
    'Before ![img](../assets/2026-12/diag.png) after\n\n\nSecond para',
    'assets/2026-12/diag.png',
  )
  assert.equal(midLine.markdown, 'Before after\n\n\nSecond para')
})

test('VaultAssetBlobCache.evict aborts inflight fetch and revokes cached URL immediately', TIMEOUT, async () => {
  const revoked: string[] = []
  let seq = 0
  let inflightAborted = false
  const cache = new VaultAssetBlobCache(
    (routePath, init) => {
      if (routePath.includes('slow.png')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            inflightAborted = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      return Promise.resolve(
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      )
    },
    {
      createObjectURL: () => `blob:evict-test-${++seq}`,
      revokeObjectURL: (url) => {
        revoked.push(url)
      },
    },
  )

  const acquired = await cache.acquire('assets/2026-12/fast.png')
  assert.ok(acquired !== null)
  assert.equal(cache.size, 1)

  const slowPromise = cache.acquire('assets/2026-12/slow.png')
  await Promise.resolve()

  cache.evict('assets/2026-12/fast.png')
  cache.evict('assets/2026-12/slow.png')

  assert.equal(cache.size, 0)
  assert.deepEqual(revoked, ['blob:evict-test-1'])
  assert.equal(inflightAborted, true)
  assert.equal(await slowPromise, null)
})

test('scanVaultAssetReferencesWithFs, queryVaultAssetsWithFs, deleteVaultAssetWithFs 409/force, and deleteVaultNoteWithFs orphan protection', TIMEOUT, async (t) => {
  const host = await openFsHost(t)
  const vaultDir = await makeTempDir('helmx-notes-asset-refs-')
  try {
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })
    await mkdir(path.join(vaultDir, 'inbox'), { recursive: true })
    const fs = host.fsFor(vaultDir)
    const LOCK_DEPS = host.lockDeps()

    const orphan = await writeVaultAssetWithFs(
      fs,
      { filename: 'orphan.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 0, 0) },
      LOCK_DEPS,
    )
    const shared = await writeVaultAssetWithFs(
      fs,
      { filename: 'shared.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 5, 0) },
      LOCK_DEPS,
    )
    const rawHeld = await writeVaultAssetWithFs(
      fs,
      { filename: 'raw.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 10, 0) },
      LOCK_DEPS,
    )
    const excluded = await writeVaultAssetWithFs(
      fs,
      { filename: 'excluded.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 15, 0) },
      LOCK_DEPS,
    )

    await writeFile(
      path.join(vaultDir, 'topics', 'note-a.md'),
      [
        '# Note A',
        '',
        `![Orphan](../${orphan.path})`,
        `![Shared](../${shared.path})`,
        `![Excluded](../${excluded.path})`,
        `![Missing](../assets/2026-12/missing.png)`,
      ].join('\n'),
      'utf-8',
    )
    await writeFile(
      path.join(vaultDir, 'topics', 'note-b.md'),
      `# Note B\n\n<img src="../${shared.path}">\n`,
      'utf-8',
    )
    await writeFile(
      path.join(vaultDir, 'inbox', 'note-c.md'),
      `# Note C\n\n---\n\n### 原始记录\n[raw]: ../${rawHeld.path}\n`,
      'utf-8',
    )

    // 1. queryVaultAssetsWithFs scoped to note-a with includeReferences
    const queried = await queryVaultAssetsWithFs(fs, host.scanNodeTree, {
      notePath: 'topics/note-a.md',
      includeReferences: true,
    })
    assert.ok(sameRealPath(queried.vaultDir, vaultDir))
    assert.equal(queried.referenceScanComplete, true)
    assert.deepEqual(
      queried.assets.map((a) => ({
        path: a.path,
        existsOnDisk: a.existsOnDisk,
        referencedBy: a.referencedBy,
      })),
      [
        { path: orphan.path, existsOnDisk: true, referencedBy: ['topics/note-a.md'] },
        { path: shared.path, existsOnDisk: true, referencedBy: ['topics/note-a.md', 'topics/note-b.md'] },
        { path: excluded.path, existsOnDisk: true, referencedBy: ['topics/note-a.md'] },
        { path: 'assets/2026-12/missing.png', existsOnDisk: false, referencedBy: ['topics/note-a.md'] },
      ],
    )

    // Full listing (no notePath) also resolves references across the raw-record section of note-c.
    const listedAll = await queryVaultAssetsWithFs(fs, host.scanNodeTree, { includeReferences: true })
    assert.deepEqual(
      listedAll.assets
        .filter((a) => a.path === rawHeld.path)
        .map((a) => a.referencedBy),
      [['inbox/note-c.md']],
    )

    // 2. deleteVaultAssetWithFs rejects referenced asset with 409 notes_asset_in_use unless force: true
    await assertRejectsCode(
      () => deleteVaultAssetWithFs(fs, rawHeld.path, LOCK_DEPS),
      'notes_asset_in_use',
      409,
    )
    const forced = await deleteVaultAssetWithFs(fs, rawHeld.path, LOCK_DEPS, { force: true })
    assert.deepEqual(forced, { path: rawHeld.path, deleted: true })
    assert.equal(existsSync(path.join(vaultDir, ...rawHeld.path.split('/'))), false)

    // 3. deleteVaultNoteWithFs with deleteOrphanAssets + excludeAssets deletes orphan, keeps shared/excluded, reports missing
    const noteDeps: DeleteVaultNoteWithFsDeps = {
      withTargetLock: host.withTargetLock,
      deleteAsset: (assetRelPath) => deleteVaultAssetWithinVaultLockWithFs(fs, assetRelPath),
      normalizeAssetPath: normalizeAssetRelPath,
    }
    const deletedNote = await deleteVaultNoteWithFs(fs, 'topics/note-a.md', noteDeps, {
      deleteOrphanAssets: true,
      excludeAssets: [excluded.path],
    })
    assert.equal(deletedNote.deleted, true)
    assert.deepEqual(deletedNote.deletedAssets, [orphan.path])
    assert.deepEqual(deletedNote.retainedAssets, [
      { path: shared.path, reason: 'referenced_by_other_notes', referencedBy: ['topics/note-b.md'] },
      { path: excluded.path, reason: 'excluded' },
      { path: 'assets/2026-12/missing.png', reason: 'not_found' },
    ])
    assert.equal(existsSync(path.join(vaultDir, ...orphan.path.split('/'))), false)
    assert.equal(existsSync(path.join(vaultDir, ...shared.path.split('/'))), true)
    assert.equal(existsSync(path.join(vaultDir, ...excluded.path.split('/'))), true)

    // 4. Incomplete vault scan (oversized >1MiB markdown file) blocks auto-deletion cleanly
    await writeFile(
      path.join(vaultDir, 'topics', 'huge.md'),
      'x'.repeat(NOTES_MAX_FILE_BYTES + 16),
      'utf-8',
    )
    const scanIncomplete = await scanVaultAssetReferencesWithFs(fs)
    assert.equal(scanIncomplete.scanComplete, false)
    assert.equal(scanIncomplete.skippedNoteCount, 1)

    await writeFile(
      path.join(vaultDir, 'topics', 'note-only-excluded.md'),
      `# Only Excluded\n\n![Ex](../${excluded.path})\n`,
      'utf-8',
    )
    await assertRejectsCode(
      () => deleteVaultAssetWithFs(fs, excluded.path, LOCK_DEPS),
      'notes_asset_in_use',
      409,
    )
    const deletedUnderIncomplete = await deleteVaultNoteWithFs(fs, 'topics/note-only-excluded.md', noteDeps, {
      deleteOrphanAssets: true,
    })
    assert.deepEqual(deletedUnderIncomplete.deletedAssets, [])
    assert.deepEqual(deletedUnderIncomplete.retainedAssets, [
      { path: excluded.path, reason: 'reference_scan_incomplete' },
    ])
    assert.equal(existsSync(path.join(vaultDir, ...excluded.path.split('/'))), true)

    // 5. Deleting a symlinked note leaf is refused by ScopedNodeFs (403) and never unlinks the target
    await symlink(path.join(vaultDir, 'topics', 'note-b.md'), path.join(vaultDir, 'topics', 'linked.md'))
    await assertRejectsCode(
      () => deleteVaultNoteWithFs(fs, 'topics/linked.md', noteDeps),
      'notes_path_escape',
      403,
    )
    assert.equal(existsSync(path.join(vaultDir, 'topics', 'note-b.md')), true)
  } finally {
    await cleanupDir(vaultDir)
  }
})

test('external vault assets: allowAnyVaultFolder stream-read security + multi-vault VaultAssetBlobCache isolation', TIMEOUT, async (t) => {
  const host = await openFsHost(t)
  const vaultDir = await makeTempDir('helmx-notes-ext-assets-')
  const outsideDir = await makeTempDir('helmx-notes-ext-outside-')
  try {
    await mkdir(path.join(vaultDir, 'images'), { recursive: true })
    await mkdir(path.join(vaultDir, '.hidden'), { recursive: true })
    await writeFile(path.join(vaultDir, 'images', 'diagram.png'), PNG_BYTES)
    await writeFile(path.join(vaultDir, '.hidden', 'secret.png'), PNG_BYTES)
    await writeFile(path.join(vaultDir, 'images', 'note.md'), '# md', 'utf-8')
    await writeFile(path.join(outsideDir, 'leak.png'), PNG_BYTES)
    await symlink(path.join(outsideDir, 'leak.png'), path.join(vaultDir, 'images', 'escape.png'))
    const fs = host.fsFor(vaultDir)

    // Default strict mode rejects non-assets/ paths
    await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'images/diagram.png'), 'validation_error', 400)

    // External vault mode streams relative non-.md image cleanly
    const readExt = await streamReadAsset(fs, 'images/diagram.png', { allowAnyVaultFolder: true })
    assert.equal(readExt.mime, 'image/png')
    assert.equal(readExt.inlineSafe, true)
    assert.deepEqual(readExt.bytes, PNG_BYTES)

    // Still blocks hidden segments, .md, and symlink escape
    await assertRejectsCode(
      () => openVaultAssetStreamWithFs(fs, '.hidden/secret.png', { allowAnyVaultFolder: true }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => openVaultAssetStreamWithFs(fs, 'images/note.md', { allowAnyVaultFolder: true }),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => openVaultAssetStreamWithFs(fs, 'images/escape.png', { allowAnyVaultFolder: true }),
      'notes_path_escape',
      403,
    )

    // Client VaultAssetBlobCache isolates identical relative paths across different vaults
    const requestedUrls: string[] = []
    let urlSeq = 0
    const cache = new VaultAssetBlobCache(
      async (routePath) => {
        requestedUrls.push(routePath)
        return new Response(PNG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-disposition': 'inline; filename="diagram.png"' },
        })
      },
      {
        createObjectURL: () => `blob:test-${++urlSeq}`,
        revokeObjectURL: () => {},
      },
    )
    const defaultBlob = await cache.acquire('assets/2026-12/pic.png', undefined, 'default')
    const extBlob = await cache.acquire('assets/2026-12/pic.png', undefined, 'work')
    assert.ok(defaultBlob !== null && extBlob !== null)
    assert.notEqual(defaultBlob.url, extBlob.url, 'same relative path in two vaults must not collide')
    assert.deepEqual(requestedUrls, [
      '/assets?path=assets%2F2026-12%2Fpic.png',
      '/assets?path=assets%2F2026-12%2Fpic.png&vault=work',
    ])
    defaultBlob.release()
    extBlob.release()
    cache.disposeAll()
  } finally {
    await cleanupDir(vaultDir)
    await cleanupDir(outsideDir)
  }
})

test('characterization (P2, pre-existing at baseline): ScopedNodeFs guards symlink LEAVES and the Vault root, but not assets/ directory symlinks', TIMEOUT, async (t) => {
  // Recorded during the 全仓精简 audit (independent review P2): the deleted local helpers (dead code at baseline
  // `eb2836dbd`, production already used `*WithFs`) enforced an extra `assets/` real-root
  // containment that the cross-node `ScopedNodeFs` port does not provide — it only rejects
  // symlink leaves (`noFollow` / `rejectSymlink`) and canonical paths outside the Vault root.
  // The assertions below document the CURRENT production behaviour so that a future
  // EnvFabric/plugin-level fix must consciously flip them; do not "fix" them by weakening
  // the Vault-root assertions, which are real invariants.
  const host = await openFsHost(t)
  const vaultDir = await makeTempDir('helmx-notes-dirsymlink-')
  const outsideDir = await makeTempDir('helmx-notes-dirsymlink-outside-')
  t.after(async () => {
    await cleanupDir(vaultDir)
    await cleanupDir(outsideDir)
  }, TIMEOUT)
  const fs = host.fsFor(vaultDir)
  const LOCK_DEPS = host.lockDeps()

  await mkdir(path.join(vaultDir, 'assets', '2026-12'), { recursive: true })
  await mkdir(path.join(vaultDir, 'inbox'), { recursive: true })
  await mkdir(path.join(vaultDir, '.obsidian'), { recursive: true })
  await writeFile(path.join(vaultDir, 'inbox', 'private.txt'), 'private sibling content', 'utf-8')
  await writeFile(path.join(vaultDir, '.obsidian', 'workspace.json'), '{"hidden":true}', 'utf-8')
  await writeFile(path.join(outsideDir, 'leak.png'), PNG_BYTES)
  await symlink(path.join(vaultDir, 'inbox'), path.join(vaultDir, 'assets', 'link-inbox'))
  await symlink(path.join(vaultDir, '.obsidian'), path.join(vaultDir, 'assets', 'link-hidden'))
  await symlink(outsideDir, path.join(vaultDir, 'assets', 'link-outside'))

  // Invariant that DOES hold: a directory symlink escaping the Vault root is refused on read,
  // write and delete (403 notes_path_escape) — the external target is never touched.
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'assets/link-outside/leak.png'), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/link-outside/leak.png', LOCK_DEPS, { force: true }), 'notes_path_escape', 403)
  await symlink(outsideDir, path.join(vaultDir, 'assets', '2099-01'))
  await assertRejectsCode(
    () => writeVaultAssetWithFs(fs, { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2099, 0, 15) }, LOCK_DEPS),
    'notes_path_escape',
    403,
  )
  assert.equal(existsSync(path.join(outsideDir, 'leak.png')), true)
  assert.deepEqual(await readdir(outsideDir), ['leak.png'])

  // KNOWN GAP (a): stream read follows an intermediate directory symlink that stays inside the
  // Vault, so a non-`assets/` file — even under a hidden directory — is reachable through the
  // default-vault `assets/...` route.
  const viaInbox = await streamReadAsset(fs, 'assets/link-inbox/private.txt')
  assert.deepEqual(viaInbox.bytes, new TextEncoder().encode('private sibling content'))
  const viaHidden = await streamReadAsset(fs, 'assets/link-hidden/workspace.json')
  assert.deepEqual(viaHidden.bytes, new TextEncoder().encode('{"hidden":true}'))

  // KNOWN GAP (b): force delete through such a directory symlink removes the sibling file.
  const deletedViaLink = await deleteVaultAssetWithFs(fs, 'assets/link-inbox/private.txt', LOCK_DEPS, { force: true })
  assert.deepEqual(deletedViaLink, { path: 'assets/link-inbox/private.txt', deleted: true })
  assert.equal(existsSync(path.join(vaultDir, 'inbox', 'private.txt')), false)

  // KNOWN GAP (c): a top-level `assets` symlink makes list_assets enumerate the target directory.
  await rm(path.join(vaultDir, 'assets'), { recursive: true, force: true })
  await symlink(path.join(vaultDir, '.obsidian'), path.join(vaultDir, 'assets'))
  const listed = await listVaultAssetsWithFs(fs, host.scanNodeTree)
  assert.deepEqual(listed.map((item) => item.path), ['assets/workspace.json'])
})
test('text-primitives: shared link href resolution, CommonMark destination encoding, and label escaping', TIMEOUT, () => {
  // resolveRelativeHrefPath: decodes and resolves relative to the note directory, then applies
  // the safety boundary shared by the assets/ (asset-refs) and .md (markdown-links) policies.
  assert.equal(resolveRelativeHrefPath('inbox/2026-12/note.md', '../../assets/2026-12/pic.png'), 'assets/2026-12/pic.png')
  assert.equal(resolveRelativeHrefPath('note.md', './topics/spec%20draft.md'), 'topics/spec draft.md')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'design.md#section'), 'topics/design.md')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'design.md?raw=1'), 'topics/design.md')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '../../../escape.md'), null, 'traversal above the Vault root')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '..'), null, 'resolving to the empty Vault root')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '.hidden/note.md'), null, 'hidden segment')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'sub/%2ehidden.md'), null, 'hidden segment after decoding')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'sub/bad%00name.md'), null, 'control character')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'sub/%E0%A4%A'), null, 'malformed percent-encoding')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'sub\\note.md'), null, 'backslash')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', 'https://example.com/a.md'), null, 'URI scheme')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '/abs/a.md'), null, 'root-absolute')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '#anchor'), null, 'pure anchor')
  assert.equal(resolveRelativeHrefPath('topics/overview.md', '   '), null, 'blank href')

  // stripMarkdownDestinationTitle
  assert.equal(stripMarkdownDestinationTitle('<../assets/a b.png> "title"'), '../assets/a b.png')
  assert.equal(stripMarkdownDestinationTitle('a.png "title"'), 'a.png')
  assert.equal(stripMarkdownDestinationTitle('   '), '')

  // encodeMarkdownLinkPath: per-segment CommonMark encoding, `.`/`..` untouched, readable Unicode kept.
  assert.equal(encodeMarkdownLinkPath('../../assets/2026-12/arch (1).png'), '../../assets/2026-12/arch%20%281%29.png')
  assert.equal(encodeMarkdownLinkPath('topics/架构 图.md'), 'topics/架构%20图.md')
  assert.equal(encodeMarkdownLinkPath('a#b?c%d[e].md'), 'a%23b%3Fc%25d%5Be%5D.md')

  // escapeMarkdownLinkLabel
  assert.equal(escapeMarkdownLinkLabel('Q4 [report]\nfinal', 'fallback'), 'Q4 \\[report\\] final')
  assert.equal(escapeMarkdownLinkLabel('  \n ', 'fallback'), 'fallback')
})
