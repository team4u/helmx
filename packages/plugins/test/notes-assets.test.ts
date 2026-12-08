/**
 * Unit & filesystem security tests for `builtin:notes` binary assets backend
 * (`packages/plugins/src/notes/assets.ts`), `asset-refs.ts`, `text-primitives.ts`,
 * and `client/asset-cache.ts`.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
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
  AVIF_BYTES,
  GIF87_BYTES,
  GIF89_BYTES,
  HTML_BYTES,
  JPEG_BYTES,
  MP3_FRAME_BYTES,
  MP3_ID3_BYTES,
  MP4_BYTES,
  OGG_BYTES,
  PDF_BYTES,
  PNG_BYTES,
  SVG_BYTES,
  WAV_BYTES,
  WEBM_BYTES,
  WEBP_BYTES,
  assertThrowsValidation,
  openNotesFsHost,
  openNotesTestDir,
  streamReadAsset,
  writeTestFiles,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode, sameRealPath } from './helpers/plugin-test-env.js'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

test('constants & normalizeAssetRelPath: enforces strict assets/... POSIX relative paths and rejects escapes, hidden segments, and .md', () => {
  assert.equal(NOTES_ASSET_DIR, 'assets')
  assert.equal(NOTES_MAX_ASSET_BYTES, 20 * 1024 * 1024)
  assert.equal(NOTES_MAX_SCAN_ASSETS, 2000)

  for (const [input, expected] of [
    ['assets/2026-12/pic.png', 'assets/2026-12/pic.png'],
    ['  assets/2026-12/架构图 (1).png  ', 'assets/2026-12/架构图 (1).png'],
    ['assets/file.bin', 'assets/file.bin'],
  ] as const) {
    assert.equal(normalizeAssetRelPath(input), expected)
  }

  for (const bad of [
    '', '   ', 'assets', 'assets/', 'Assets/2026-12/pic.png', 'inbox/2026-12/pic.png',
    'topics/diagram.png', 'pic.png', '/assets/2026-12/pic.png', '../assets/2026-12/pic.png',
    'assets/../inbox/note.md', 'assets/2026-12/../../etc/passwd', 'assets\\2026-12\\pic.png',
    'C:assets/pic.png', 'C:/assets/pic.png', 'assets/2026-12/a\0b.png', 'assets/2026-12/a\nb.png',
    'assets/.hidden/pic.png', 'assets/2026-12/.DS_Store', 'assets/./pic.png', 'assets//pic.png',
    'assets/2026-12/note.md', 'assets/2026-12/README.MD', 'assets/mixed.Md',
  ]) {
    assertThrowsValidation(() => normalizeAssetRelPath(bad), `should reject '${bad}'`)
  }
  assertThrowsValidation(() => normalizeAssetRelPath(null as unknown as string), 'should reject non-string')
})

test('sanitizeAssetFilename: sanitizes unsafe names, neutralizes Windows reserved names, rejects .md, and bounds long names', () => {
  for (const [input, expected] of [
    ['架构图   (1).png', '架构图 (1).png'],
    ['../../evil/photo.png', 'photo.png'],
    ['C:\\Users\\alice\\shot.jpg', 'shot.jpg'],
    ['a<b>c:d"e|f?g*h.png', 'abcdefgh.png'],
    ['...hidden.png', 'hidden.png'],
    ['CON.png', 'file-CON.png'],
    ['nul', 'file-nul'],
    ['LPT9.tar.gz', 'file-LPT9.tar.gz'],
    ['com1.txt', 'file-com1.txt'],
    ['', 'attachment.bin'],
    ['   ', 'attachment.bin'],
    ['...', 'attachment.bin'],
    ['///', 'attachment.bin'],
    ['<>:"|?*', 'attachment.bin'],
    ['preview.md.png', 'preview.md.png'],
  ] as const) {
    assert.equal(sanitizeAssetFilename(input), expected)
  }

  const bounded = sanitizeAssetFilename(`${'架构设计说明文档'.repeat(20)}.png`)
  assert.ok(bounded.endsWith('.png') && Buffer.byteLength(bounded, 'utf-8') <= 160)

  for (const mdName of ['note.md', 'README.MD', 'dir/note.md', 'note.md.', 'note.md   ', '.md']) {
    assertThrowsValidation(() => sanitizeAssetFilename(mdName), `should reject '${mdName}'`)
  }
})

test('writeVaultAssetWithFs allocates collision-free assets/YYYY-MM slots (regular occupants advance the suffix) and fail-closes with 403 on a dangling-symlink slot (intentional contract)', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-alloc-')
  const fs = host.fsFor(vaultDir)
  const lockDeps = host.lockDeps()
  const fixedNow = new Date(2026, 11, 3, 14, 5, 9)

  const first = await writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: PNG_BYTES, now: fixedNow }, lockDeps)
  assert.equal(first.path, 'assets/2026-12/20261203-140509-arch (1).png')

  const second = await writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: JPEG_BYTES, now: fixedNow }, lockDeps)
  assert.equal(second.path, 'assets/2026-12/20261203-140509-arch (1)-2.png')
  assert.deepEqual((await streamReadAsset(fs, first.path)).bytes, PNG_BYTES)

  // Dangling symlink planted at -3 fail-closes with 403 notes_path_escape (intentional cross-node contract).
  await symlink('/nonexistent/dangling', path.join(vaultDir, 'assets', '2026-12', '20261203-140509-arch (1)-3.png'))
  await assertRejectsCode(
    () => writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: GIF89_BYTES, now: fixedNow }, lockDeps),
    'notes_path_escape',
    403,
  )
})

test('buildRelativeAssetMarkdownLink: computes exact POSIX relative paths and CommonMark-encodes spaces/parens/#/question/percent', () => {
  for (const [notePath, assetPath, expected] of [
    ['inbox/2026-12/note.md', 'assets/2026-12/pic.png', '../../assets/2026-12/pic.png'],
    ['topics/arch.md', 'assets/2026-12/pic.png', '../assets/2026-12/pic.png'],
    ['readme.md', 'assets/2026-12/pic.png', 'assets/2026-12/pic.png'],
  ] as const) {
    assert.equal(computeRelativeAssetPath(notePath, assetPath), expected)
  }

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
  const zhLink = buildRelativeAssetMarkdownLink('inbox/2026-12/note.md', 'assets/2026-12/架构图 (1).png', '架构图 (1).png', true)
  assert.equal(zhLink, '![架构图 (1).png](../../assets/2026-12/架构图%20%281%29.png)')
  assert.equal(decodeURIComponent('../../assets/2026-12/架构图%20%281%29.png'), '../../assets/2026-12/架构图 (1).png')
})

test('sniffAssetMime: detects magic bytes across media formats and strictly marks SVG/HTML/XML/JS/CSS/text/unknown as inlineSafe=false', () => {
  const cases: ReadonlyArray<readonly [Uint8Array, string, string, boolean]> = [
    [PNG_BYTES, 'mystery.bin', 'image/png', true],
    [JPEG_BYTES, 'mystery.bin', 'image/jpeg', true],
    [GIF89_BYTES, 'anim.bin', 'image/gif', true],
    [GIF87_BYTES, 'anim.bin', 'image/gif', true],
    [WEBP_BYTES, 'shot.bin', 'image/webp', true],
    [AVIF_BYTES, 'photo.bin', 'image/avif', true],
    [PDF_BYTES, 'doc.bin', 'application/pdf', true],
    [MP3_ID3_BYTES, 'track.bin', 'audio/mpeg', true],
    [MP3_FRAME_BYTES, 'raw.mp3', 'audio/mpeg', true],
    [OGG_BYTES, 'voice.ogg', 'audio/ogg', true],
    [OGG_BYTES, 'clip.ogv', 'video/ogg', true],
    [WAV_BYTES, 'sound.bin', 'audio/wav', true],
    [MP4_BYTES, 'video.bin', 'video/mp4', true],
    [WEBM_BYTES, 'video.bin', 'video/webm', true],
    // XSS & kernel redaction guard: SVG/HTML/XML/JS/CSS/text/unknown MUST NEVER be inlineSafe.
    [SVG_BYTES, 'diagram.svg', 'image/svg+xml', false],
    [SVG_BYTES, 'disguised.png', 'image/svg+xml', false],
    [enc('<?xml version="1.0"?><svg></svg>'), 'xml-svg.png', 'image/svg+xml', false],
    [HTML_BYTES, 'index.html', 'text/html', false],
    [HTML_BYTES, 'disguised.jpg', 'text/html', false],
    [enc('<?xml version="1.0"?><a/>'), 'data.xml', 'application/xml', false],
    [enc('console.log(1)'), 'app.js', 'text/javascript', false],
    [enc('body { color: red }'), 'style.css', 'text/css', false],
    [enc('a,b\n1,2\n'), 'table.csv', 'text/csv', false],
    [enc('hello'), 'notes.txt', 'text/plain', false],
    [enc('not actually a png'), 'fake.png', 'application/octet-stream', false],
  ]
  for (const [bytes, filename, mime, inlineSafe] of cases) {
    assert.deepEqual(sniffAssetMime(bytes, filename), { mime, inlineSafe }, `sniffAssetMime(${filename})`)
  }
})

test('buildAssetContentDisposition & buildAssetDownloadResponse: handles Unicode RFC 5987, ETag/304, nosniff, and forces octet-stream attachment for SVG/CSV/download', async () => {
  const zhDisp = buildAssetContentDisposition('架构图 (2026) "v1"\r\n.png', false)
  assert.ok(/^attachment; filename="[^"]+"; filename\*=UTF-8''/.test(zhDisp))
  assert.equal(new Headers({ 'content-disposition': zhDisp }).get('content-disposition'), zhDisp)
  assert.ok(!zhDisp.includes('\r') && !zhDisp.includes('\n'))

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

  const inlineRes = buildAssetDownloadResponse(pngAsset)
  assert.equal(inlineRes.status, 200)
  assert.equal(inlineRes.headers.get('content-type'), 'image/png')
  assert.match(inlineRes.headers.get('content-disposition') ?? '', /^inline;/)
  assert.equal(inlineRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(inlineRes.headers.get('cache-control'), 'private, no-cache')
  assert.equal(inlineRes.headers.get('etag'), '"abc123"')
  assert.equal(inlineRes.headers.get('content-length'), String(PNG_BYTES.byteLength))
  assert.deepEqual(new Uint8Array(await inlineRes.arrayBuffer()), PNG_BYTES)

  const dlRes = buildAssetDownloadResponse(pngAsset, { download: true })
  assert.equal(dlRes.status, 200)
  assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/)

  for (const inm of ['"abc123"', 'W/"abc123"', '"other", "abc123"', '*']) {
    const notMod = buildAssetDownloadResponse(pngAsset, { ifNoneMatch: inm })
    assert.equal(notMod.status, 304, `If-None-Match=${inm} returns 304`)
    assert.equal(notMod.headers.get('etag'), '"abc123"')
    assert.equal(notMod.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(notMod.headers.get('cache-control'), 'private, no-cache')
    assert.equal((await notMod.arrayBuffer()).byteLength, 0)
  }
  assert.equal(buildAssetDownloadResponse(pngAsset, { ifNoneMatch: '"different"' }).status, 200)

  const svgRes = buildAssetDownloadResponse(
    { ...pngAsset, path: 'assets/2026-12/d.svg', name: 'd.svg', bytes: SVG_BYTES, mime: 'image/svg+xml', inlineSafe: false, size: SVG_BYTES.byteLength, sha256: 'svgsha' },
    { download: false },
  )
  assert.equal(svgRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(svgRes.headers.get('content-disposition') ?? '', /^attachment;/)
  assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff')

  const gbkCsvBytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x32, 0x33, 0x0a])
  const csvRes = buildAssetDownloadResponse({
    ...pngAsset,
    path: 'assets/2026-12/报表.csv',
    name: '报表.csv',
    bytes: gbkCsvBytes,
    mime: 'text/csv',
    inlineSafe: false,
    size: gbkCsvBytes.byteLength,
    sha256: 'csvsha',
  })
  assert.equal(csvRes.headers.get('content-type'), 'application/octet-stream')
  assert.equal(csvRes.headers.get('content-length'), String(gbkCsvBytes.byteLength))
  assert.deepEqual(new Uint8Array(await csvRes.arrayBuffer()), gbkCsvBytes)
})

test('readAssetUploadStreamWithLimit: streams chunks, fast-rejects Content-Length > limit, and aborts stream immediately on overflow', async () => {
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
  assert.deepEqual(await readAssetUploadStreamWithLimit(okReq, 1024), PNG_BYTES)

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
  assert.equal(pulledOnHeaderReject, 0)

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
  const hugeReq = new Request('http://localhost/upload', { method: 'POST', body: hugeStream, duplex: 'half' } as RequestInit)
  await assertRejectsCode(() => readAssetUploadStreamWithLimit(hugeReq), 'notes_asset_too_large', 413)
  assert.equal(streamCancelled, true)
  assert.ok(chunksPulled <= 22)

  assert.equal((await readAssetUploadStreamWithLimit(new Request('http://localhost/upload', { method: 'POST' }))).byteLength, 0)
})

test('Vault asset lifecycle via ScopedNodeFs: write, stream-read, list, import, delete, collision no-overwrite, and symlink containment attacks', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-vault-')
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-outside-')
  const fs = host.fsFor(vaultDir)
  const lockDeps = host.lockDeps()
  const fixedNow = new Date(2026, 11, 3, 9, 30, 0)

  // 1-2. PNG (image link) & SVG (non-image link)
  const savedPng = await writeVaultAssetWithFs(
    fs,
    { filename: 'arch (1).png', bytes: PNG_BYTES, notePath: 'inbox/2026-12/meeting.md', now: fixedNow },
    lockDeps,
  )
  assert.equal(savedPng.path, 'assets/2026-12/20261203-093000-arch (1).png')
  assert.equal(savedPng.name, '20261203-093000-arch (1).png')
  assert.equal(savedPng.mime, 'image/png')
  assert.equal(savedPng.inlineSafe, true)
  assert.equal(savedPng.size, PNG_BYTES.byteLength)
  assert.equal(savedPng.relativePath, '../../assets/2026-12/20261203-093000-arch%20%281%29.png')
  assert.equal(savedPng.markdownLink, '![arch (1).png](../../assets/2026-12/20261203-093000-arch%20%281%29.png)')

  const savedSvg = await writeVaultAssetWithFs(
    fs,
    { filename: 'diagram.svg', bytes: SVG_BYTES, notePath: 'topics/arch.md', now: fixedNow },
    lockDeps,
  )
  assert.equal(savedSvg.mime, 'image/svg+xml')
  assert.equal(savedSvg.inlineSafe, false)
  assert.equal(savedSvg.markdownLink, '[diagram.svg](../assets/2026-12/20261203-093000-diagram.svg)')

  // 3. Concurrent writes serialized by month-folder target lock without overwriting.
  const pngA = new Uint8Array([...PNG_BYTES, 0xaa])
  const pngB = new Uint8Array([...PNG_BYTES, 0xbb])
  const [resA, resB] = await Promise.all([
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngA, now: fixedNow }, lockDeps),
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngB, now: fixedNow }, lockDeps),
  ])
  assert.deepEqual(
    [resA.path, resB.path].sort(),
    ['assets/2026-12/20261203-093000-arch (1)-2.png', 'assets/2026-12/20261203-093000-arch (1)-3.png'],
  )
  const readOriginal = await streamReadAsset(fs, savedPng.path)
  assert.deepEqual(readOriginal.bytes, PNG_BYTES)
  assert.equal(readOriginal.mime, 'image/png')
  assert.equal(readOriginal.inlineSafe, true)
  assert.deepEqual((await streamReadAsset(fs, resA.path)).bytes, pngA)
  assert.deepEqual((await streamReadAsset(fs, resB.path)).bytes, pngB)

  // 4. importVaultAssetWithFs & validation errors
  const externalPdf = path.join(outsideDir, 'spec (final).pdf')
  const externalMd = path.join(outsideDir, 'notes.md')
  await writeTestFiles(outsideDir, { 'spec (final).pdf': PDF_BYTES, 'notes.md': '# Markdown', 'secret.png': PNG_BYTES })
  const imported = await importVaultAssetWithFs(
    fs,
    { sourcePath: externalPdf, notePath: 'projects/plan.md', now: new Date(2026, 11, 3, 10, 0, 0) },
    lockDeps,
  )
  assert.equal(imported.mime, 'application/pdf')
  assert.equal(imported.inlineSafe, true)
  assert.equal(imported.markdownLink, '[spec (final).pdf](../assets/2026-12/20261203-100000-spec%20%28final%29.pdf)')

  for (const [input, code, status] of [
    [{ sourcePath: 'relative/file.png' }, 'validation_error', 400],
    [{ sourcePath: outsideDir }, 'validation_error', 400],
    [{ sourcePath: path.join(outsideDir, 'missing.png') }, 'not_found', 404],
    [{ sourcePath: externalMd }, 'validation_error', 400],
    [{ sourcePath: externalPdf, filename: 'renamed.md' }, 'validation_error', 400],
  ] as const) {
    await assertRejectsCode(() => importVaultAssetWithFs(fs, input, lockDeps), code, status)
  }

  // 5. Security: hidden files, .md in assets/, and escaping/sibling/internal symlinks
  await writeTestFiles(vaultDir, {
    'assets/2026-12/.secret.png': PNG_BYTES,
    'assets/2026-12/stray.md': '# stray',
    'inbox/private.txt': 'private sibling content',
  })
  const outsideSecret = path.join(outsideDir, 'secret.png')
  await symlink(outsideSecret, path.join(vaultDir, 'assets/2026-12/escape.png'))
  await symlink(path.join(vaultDir, 'inbox/private.txt'), path.join(vaultDir, 'assets/2026-12/sibling-escape.txt'))
  await symlink(path.join(vaultDir, ...savedPng.path.split('/')), path.join(vaultDir, 'assets/2026-12/internal-link.png'))

  await utimes(path.join(vaultDir, ...savedPng.path.split('/')), new Date(2026, 0, 1), new Date(2026, 0, 1))
  const newerTime = new Date(Date.now() + 60_000)
  await utimes(path.join(vaultDir, ...imported.path.split('/')), newerTime, newerTime)

  const listed = await listVaultAssetsWithFs(fs, host.scanNodeTree)
  const listedPaths = listed.map((item) => item.path)
  assert.equal(listed[0]?.path, imported.path)
  assert.ok(listedPaths.includes(savedPng.path) && listedPaths.includes(savedSvg.path))
  for (const forbidden of ['.secret.png', '.md', 'escape.png', 'sibling-escape.txt']) {
    assert.ok(!listedPaths.some((p) => p.includes(forbidden)), `should exclude ${forbidden}`)
  }
  const listedSvg = listed.find((item) => item.path === savedSvg.path)!
  assert.equal(listedSvg.mime, 'image/svg+xml')
  assert.equal(listedSvg.inlineSafe, false)

  const abortController = new AbortController()
  abortController.abort()
  assert.deepEqual(await listVaultAssetsWithFs(fs, host.scanNodeTree, { signal: abortController.signal }), [])

  for (const [relPath, code, status] of [
    ['assets/2026-12/escape.png', 'notes_path_escape', 403],
    ['assets/2026-12/sibling-escape.txt', 'notes_path_escape', 403],
    ['assets/2026-12/internal-link.png', 'notes_path_escape', 403],
    ['inbox/private.txt', 'validation_error', 400],
    ['assets/2026-12/missing.png', 'not_found', 404],
  ] as const) {
    await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, relPath), code, status)
  }

  await symlink(outsideDir, path.join(vaultDir, 'assets/2027-01'))
  await assertRejectsCode(
    () => writeVaultAssetWithFs(fs, { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2027, 0, 15, 12, 0, 0) }, lockDeps),
    'notes_path_escape',
    403,
  )

  // 6. deleteVaultAssetWithFs rejects symlink leaves, deletes real asset
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/2026-12/escape.png', lockDeps), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/2026-12/internal-link.png', lockDeps), 'notes_path_escape', 403)
  assert.equal(existsSync(outsideSecret), true)
  assert.equal(existsSync(path.join(vaultDir, ...savedPng.path.split('/'))), true)

  assert.deepEqual(await deleteVaultAssetWithFs(fs, savedSvg.path, lockDeps), { path: savedSvg.path, deleted: true })
  assert.equal(existsSync(path.join(vaultDir, ...savedSvg.path.split('/'))), false)
  assert.equal((await readFile(path.join(vaultDir, ...savedPng.path.split('/')))).byteLength, PNG_BYTES.byteLength)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, savedSvg.path, lockDeps), 'not_found', 404)
})

test('JSON Schemas: all asset action schemas contain strictly plain English descriptions (zero Han characters)', () => {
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
        assert.equal(typeof value, 'string')
        assert.ok((value as string).trim().length > 0)
        assert.equal(HAN_RE.test(value as string), false, `${pathLabel}.description must be plain English`)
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
  assert.ok(descriptionCount >= 15)
})

test('asset-refs & client parity: extracts inline, image, reference-def, and HTML refs cleanly while removing targets losslessly', () => {
  const notePath = 'topics/guide.md'
  const markdown = [
    '# Guide', '',
    'Inline ![Diagram](../assets/2026-12/diag.png) and [Spec](../assets/2026-12/spec%20%281%29.pdf).', '',
    'Ref [ref-doc] and <img src="../assets/2026-12/html-shot.png" alt="shot">', '',
    'See also [Read PDF](../assets/2026-12/download.zip) inside <a href="../assets/2026-12/archive.tar">tar</a>.', '',
    '```markdown', '![Ignored Code](../assets/2026-12/in-fence.png)', '[ref-code]: ../assets/2026-12/in-fence-ref.png', '```', '',
    'And inline code `![IgnoredInline](../assets/2026-12/in-code.png)` is ignored.', '',
    '[ref-doc]: ../assets/2026-12/ref-target.png',
  ].join('\n')

  const expectedPaths = [
    'assets/2026-12/diag.png', 'assets/2026-12/spec (1).pdf', 'assets/2026-12/html-shot.png',
    'assets/2026-12/download.zip', 'assets/2026-12/archive.tar', 'assets/2026-12/ref-target.png',
  ]
  assert.deepEqual(extractNoteAssetReferences(notePath, markdown).map((r) => r.assetPath), expectedPaths)
  assert.deepEqual(extractAllNoteAssetPaths(notePath, markdown), expectedPaths)

  const removedDiag = removeAssetReferencesFromMarkdown(notePath, markdown, 'assets/2026-12/diag.png')
  assert.equal(removedDiag.removedCount, 1)
  assert.equal(removedDiag.markdown.includes('diag.png'), false)
  assert.ok(removedDiag.markdown.includes('spec%20%281%29.pdf'))

  const removedRef = removeAssetReferencesFromMarkdown(notePath, removedDiag.markdown, 'assets/2026-12/ref-target.png')
  assert.equal(removedRef.removedCount, 1)
  assert.equal(removedRef.markdown.includes('[ref-doc]:'), false)
  assert.ok(removedRef.markdown.includes('![Ignored Code](../assets/2026-12/in-fence.png)'))

  assert.equal(
    removeAssetReferencesFromMarkdown(notePath, 'Before ![img](../assets/2026-12/diag.png) after\n\n\nSecond para', 'assets/2026-12/diag.png').markdown,
    'Before after\n\n\nSecond para',
  )
})

test('VaultAssetBlobCache.evict aborts inflight fetch and revokes cached URL immediately', async () => {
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
      return Promise.resolve(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'content-type': 'image/png' } }))
    },
    { createObjectURL: () => `blob:evict-test-${++seq}`, revokeObjectURL: (url) => { revoked.push(url) } },
  )

  assert.ok((await cache.acquire('assets/2026-12/fast.png')) !== null)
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

test('scanVaultAssetReferencesWithFs, queryVaultAssetsWithFs, deleteVaultAssetWithFs 409/force, and deleteVaultNoteWithFs orphan protection', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-asset-refs-')
  const fs = host.fsFor(vaultDir)
  const lockDeps = host.lockDeps()

  const orphan = await writeVaultAssetWithFs(fs, { filename: 'orphan.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 0, 0) }, lockDeps)
  const shared = await writeVaultAssetWithFs(fs, { filename: 'shared.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 5, 0) }, lockDeps)
  const rawHeld = await writeVaultAssetWithFs(fs, { filename: 'raw.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 10, 0) }, lockDeps)
  const excluded = await writeVaultAssetWithFs(fs, { filename: 'excluded.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 15, 0) }, lockDeps)

  await writeTestFiles(vaultDir, {
    'topics/note-a.md': ['# Note A', '', `![Orphan](../${orphan.path})`, `![Shared](../${shared.path})`, `![Excluded](../${excluded.path})`, '![Missing](../assets/2026-12/missing.png)'].join('\n'),
    'topics/note-b.md': `# Note B\n\n<img src="../${shared.path}">\n`,
    'inbox/note-c.md': `# Note C\n\n---\n\n### 原始记录\n[raw]: ../${rawHeld.path}\n`,
  })

  const queried = await queryVaultAssetsWithFs(fs, host.scanNodeTree, { notePath: 'topics/note-a.md', includeReferences: true })
  assert.ok(sameRealPath(queried.vaultDir, vaultDir))
  assert.equal(queried.referenceScanComplete, true)
  assert.deepEqual(
    queried.assets.map((a) => ({ path: a.path, existsOnDisk: a.existsOnDisk, referencedBy: a.referencedBy })),
    [
      { path: orphan.path, existsOnDisk: true, referencedBy: ['topics/note-a.md'] },
      { path: shared.path, existsOnDisk: true, referencedBy: ['topics/note-a.md', 'topics/note-b.md'] },
      { path: excluded.path, existsOnDisk: true, referencedBy: ['topics/note-a.md'] },
      { path: 'assets/2026-12/missing.png', existsOnDisk: false, referencedBy: ['topics/note-a.md'] },
    ],
  )

  const listedAll = await queryVaultAssetsWithFs(fs, host.scanNodeTree, { includeReferences: true })
  assert.deepEqual(listedAll.assets.filter((a) => a.path === rawHeld.path).map((a) => a.referencedBy), [['inbox/note-c.md']])

  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, rawHeld.path, lockDeps), 'notes_asset_in_use', 409)
  assert.deepEqual(await deleteVaultAssetWithFs(fs, rawHeld.path, lockDeps, { force: true }), { path: rawHeld.path, deleted: true })
  assert.equal(existsSync(path.join(vaultDir, ...rawHeld.path.split('/'))), false)

  const noteDeps: DeleteVaultNoteWithFsDeps = {
    withTargetLock: host.withTargetLock,
    deleteAsset: (assetRelPath) => deleteVaultAssetWithinVaultLockWithFs(fs, assetRelPath),
    normalizeAssetPath: normalizeAssetRelPath,
  }
  const deletedNote = await deleteVaultNoteWithFs(fs, 'topics/note-a.md', noteDeps, { deleteOrphanAssets: true, excludeAssets: [excluded.path] })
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

  // Incomplete vault scan (oversized >1MiB markdown file) blocks auto-deletion cleanly.
  await writeTestFiles(vaultDir, {
    'topics/huge.md': 'x'.repeat(NOTES_MAX_FILE_BYTES + 16),
    'topics/note-only-excluded.md': `# Only Excluded\n\n![Ex](../${excluded.path})\n`,
  })
  const scanIncomplete = await scanVaultAssetReferencesWithFs(fs)
  assert.equal(scanIncomplete.scanComplete, false)
  assert.equal(scanIncomplete.skippedNoteCount, 1)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, excluded.path, lockDeps), 'notes_asset_in_use', 409)
  const deletedUnderIncomplete = await deleteVaultNoteWithFs(fs, 'topics/note-only-excluded.md', noteDeps, { deleteOrphanAssets: true })
  assert.deepEqual(deletedUnderIncomplete.deletedAssets, [])
  assert.deepEqual(deletedUnderIncomplete.retainedAssets, [{ path: excluded.path, reason: 'reference_scan_incomplete' }])
  assert.equal(existsSync(path.join(vaultDir, ...excluded.path.split('/'))), true)

  // Deleting a symlinked note leaf is refused with 403 and never unlinks target.
  await symlink(path.join(vaultDir, 'topics/note-b.md'), path.join(vaultDir, 'topics/linked.md'))
  await assertRejectsCode(() => deleteVaultNoteWithFs(fs, 'topics/linked.md', noteDeps), 'notes_path_escape', 403)
  assert.equal(existsSync(path.join(vaultDir, 'topics/note-b.md')), true)
})

test('external vault assets: allowAnyVaultFolder stream-read security + multi-vault VaultAssetBlobCache isolation', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-ext-assets-', {
    'images/diagram.png': PNG_BYTES,
    '.hidden/secret.png': PNG_BYTES,
    'images/note.md': '# md',
  })
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-ext-outside-', { 'leak.png': PNG_BYTES })
  await symlink(path.join(outsideDir, 'leak.png'), path.join(vaultDir, 'images/escape.png'))
  const fs = host.fsFor(vaultDir)

  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'images/diagram.png'), 'validation_error', 400)
  const readExt = await streamReadAsset(fs, 'images/diagram.png', { allowAnyVaultFolder: true })
  assert.equal(readExt.mime, 'image/png')
  assert.equal(readExt.inlineSafe, true)
  assert.deepEqual(readExt.bytes, PNG_BYTES)

  for (const [relPath, code, status] of [
    ['.hidden/secret.png', 'validation_error', 400],
    ['images/note.md', 'validation_error', 400],
    ['images/escape.png', 'notes_path_escape', 403],
  ] as const) {
    await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, relPath, { allowAnyVaultFolder: true }), code, status)
  }

  const requestedUrls: string[] = []
  let urlSeq = 0
  const cache = new VaultAssetBlobCache(
    async (routePath) => {
      requestedUrls.push(routePath)
      return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png', 'content-disposition': 'inline; filename="diagram.png"' } })
    },
    { createObjectURL: () => `blob:test-${++urlSeq}`, revokeObjectURL: () => {} },
  )
  const defaultBlob = await cache.acquire('assets/2026-12/pic.png', undefined, 'default')
  const extBlob = await cache.acquire('assets/2026-12/pic.png', undefined, 'work')
  assert.ok(defaultBlob !== null && extBlob !== null && defaultBlob.url !== extBlob.url)
  assert.deepEqual(requestedUrls, ['/assets?path=assets%2F2026-12%2Fpic.png', '/assets?path=assets%2F2026-12%2Fpic.png&vault=work'])
  defaultBlob.release()
  extBlob.release()
  cache.disposeAll()
})

test('characterization (P2, pre-existing at baseline): ScopedNodeFs guards symlink LEAVES and the Vault root, but not assets/ directory symlinks', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-dirsymlink-', {
    'inbox/private.txt': 'private sibling content',
    '.obsidian/workspace.json': '{"hidden":true}',
  })
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-dirsymlink-outside-', { 'leak.png': PNG_BYTES })
  await mkdir(path.join(vaultDir, 'assets/2026-12'), { recursive: true })
  await symlink(path.join(vaultDir, 'inbox'), path.join(vaultDir, 'assets/link-inbox'))
  await symlink(path.join(vaultDir, '.obsidian'), path.join(vaultDir, 'assets/link-hidden'))
  await symlink(outsideDir, path.join(vaultDir, 'assets/link-outside'))
  await symlink(outsideDir, path.join(vaultDir, 'assets/2099-01'))

  const fs = host.fsFor(vaultDir)
  const lockDeps = host.lockDeps()

  // Vault-root escaping directory symlinks are strictly refused (403 notes_path_escape).
  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'assets/link-outside/leak.png'), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/link-outside/leak.png', lockDeps, { force: true }), 'notes_path_escape', 403)
  await assertRejectsCode(
    () => writeVaultAssetWithFs(fs, { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2099, 0, 15) }, lockDeps),
    'notes_path_escape',
    403,
  )
  assert.equal(existsSync(path.join(outsideDir, 'leak.png')), true)
  assert.deepEqual(await readdir(outsideDir), ['leak.png'])

  // Documented baseline gaps for in-vault directory symlinks:
  assert.deepEqual((await streamReadAsset(fs, 'assets/link-inbox/private.txt')).bytes, enc('private sibling content'))
  assert.deepEqual((await streamReadAsset(fs, 'assets/link-hidden/workspace.json')).bytes, enc('{"hidden":true}'))
  assert.deepEqual(await deleteVaultAssetWithFs(fs, 'assets/link-inbox/private.txt', lockDeps, { force: true }), {
    path: 'assets/link-inbox/private.txt',
    deleted: true,
  })
  assert.equal(existsSync(path.join(vaultDir, 'inbox/private.txt')), false)

  await rm(path.join(vaultDir, 'assets'), { recursive: true, force: true })
  await symlink(path.join(vaultDir, '.obsidian'), path.join(vaultDir, 'assets'))
  assert.deepEqual((await listVaultAssetsWithFs(fs, host.scanNodeTree)).map((item) => item.path), ['assets/workspace.json'])
})

test('text-primitives: shared link href resolution, CommonMark destination encoding, and label escaping', () => {
  for (const [notePath, href, expected] of [
    ['inbox/2026-12/note.md', '../../assets/2026-12/pic.png', 'assets/2026-12/pic.png'],
    ['note.md', './topics/spec%20draft.md', 'topics/spec draft.md'],
    ['topics/overview.md', 'design.md#section', 'topics/design.md'],
    ['topics/overview.md', 'design.md?raw=1', 'topics/design.md'],
    ['topics/overview.md', '../../../escape.md', null],
    ['topics/overview.md', '..', null],
    ['topics/overview.md', '.hidden/note.md', null],
    ['topics/overview.md', 'sub/%2ehidden.md', null],
    ['topics/overview.md', 'sub/bad%00name.md', null],
    ['topics/overview.md', 'sub/%E0%A4%A', null],
    ['topics/overview.md', 'sub\\note.md', null],
    ['topics/overview.md', 'https://example.com/a.md', null],
    ['topics/overview.md', '/abs/a.md', null],
    ['topics/overview.md', '#anchor', null],
    ['topics/overview.md', '   ', null],
  ] as const) {
    assert.equal(resolveRelativeHrefPath(notePath, href), expected, `resolveRelativeHrefPath(${href})`)
  }

  assert.equal(stripMarkdownDestinationTitle('<../assets/a b.png> "title"'), '../assets/a b.png')
  assert.equal(stripMarkdownDestinationTitle('a.png "title"'), 'a.png')
  assert.equal(stripMarkdownDestinationTitle('   '), '')
  assert.equal(encodeMarkdownLinkPath('../../assets/2026-12/arch (1).png'), '../../assets/2026-12/arch%20%281%29.png')
  assert.equal(encodeMarkdownLinkPath('topics/架构 图.md'), 'topics/架构%20图.md')
  assert.equal(encodeMarkdownLinkPath('a#b?c%d[e].md'), 'a%23b%3Fc%25d%5Be%5D.md')
  assert.equal(escapeMarkdownLinkLabel('Q4 [report]\nfinal', 'fallback'), 'Q4 \\[report\\] final')
  assert.equal(escapeMarkdownLinkLabel('  \n ', 'fallback'), 'fallback')
})
