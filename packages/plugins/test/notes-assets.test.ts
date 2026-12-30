/**
 * Unit & filesystem security tests for `builtin:notes` binary assets, asset-refs, text-primitives, and client asset-cache.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, symlink, utimes } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { test } from 'vitest'
import {
  DELETE_ASSET_INPUT_SCHEMA, DELETE_ASSET_OUTPUT_SCHEMA, IMPORT_ASSET_INPUT_SCHEMA, IMPORT_ASSET_OUTPUT_SCHEMA,
  LIST_ASSETS_INPUT_SCHEMA, LIST_ASSETS_OUTPUT_SCHEMA, NOTES_ASSET_DIR, NOTES_MAX_ASSET_BYTES, NOTES_MAX_SCAN_ASSETS,
  buildAssetContentDisposition, buildAssetStreamDownloadResponse, buildRelativeAssetMarkdownLink, computeRelativeAssetPath,
  deleteVaultAssetWithinVaultLockWithFs, deleteVaultAssetWithFs, importVaultAssetWithFs, listVaultAssetsWithFs,
  normalizeAssetRelPath, openVaultAssetStreamWithFs, queryVaultAssetsWithFs, readAssetUploadStreamWithLimit,
  sanitizeAssetFilename, sniffAssetMime, writeVaultAssetWithFs,
} from '../src/notes/assets.js'
import { extractNoteAssetReferences } from '../src/notes/asset-refs.js'
import { NOTES_MAX_FILE_BYTES } from '../src/notes/contracts.js'
import { encodeMarkdownLinkPath, escapeMarkdownLinkLabel, resolveRelativeHrefPath, stripMarkdownDestinationTitle } from '../src/notes/text-primitives.js'
import { FS_CONCURRENT_READS, deleteVaultNoteWithFs, scanVaultAssetReferencesWithFs, type DeleteVaultNoteWithFsDeps } from '../src/notes/vault.js'
import { VaultAssetBlobCache, extractAllNoteAssetPaths, removeAssetReferencesFromMarkdown } from '../src/notes/client/asset-cache.ts'
import {
  AVIF_BYTES, GIF87_BYTES, GIF89_BYTES, HTML_BYTES, JPEG_BYTES, MP3_FRAME_BYTES, MP3_ID3_BYTES, MP4_BYTES,
  OGG_BYTES, PDF_BYTES, PNG_BYTES, SVG_BYTES, WAV_BYTES, WEBM_BYTES, WEBP_BYTES,
  assertThrowsValidation, openNotesFsHost, openNotesTestDir, streamReadAsset, writeTestFiles,
} from './helpers/notes-test-harness.js'
import { assertRejectsCode, deferred, sameRealPath } from './helpers/plugin-test-env.js'

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

test('normalizeAssetRelPath, sanitizeAssetFilename, markdown links, text-primitives, MIME sniffing, and English schemas', () => {
  assert.deepEqual([NOTES_ASSET_DIR, NOTES_MAX_ASSET_BYTES, NOTES_MAX_SCAN_ASSETS], ['assets', 20 * 1024 * 1024, 2000])
  for (const [inp, exp] of [['assets/2026-12/pic.png', 'assets/2026-12/pic.png'], ['  assets/2026-12/架构图 (1).png  ', 'assets/2026-12/架构图 (1).png'], ['assets/file.bin', 'assets/file.bin']] as const) {
    assert.equal(normalizeAssetRelPath(inp), exp)
  }
  for (const bad of ['', '   ', 'assets', 'assets/', 'Assets/2026-12/pic.png', 'inbox/2026-12/pic.png', 'pic.png', '/assets/2026-12/pic.png', '../assets/2026-12/pic.png', 'assets/../inbox/note.md', 'assets\\2026-12\\pic.png', 'C:assets/pic.png', 'assets/2026-12/a\0b.png', 'assets/2026-12/a\nb.png', 'assets/.hidden/pic.png', 'assets/2026-12/.DS_Store', 'assets/./pic.png', 'assets//pic.png', 'assets/2026-12/note.md', 'assets/2026-12/README.MD', 'assets/mixed.Md']) {
    assertThrowsValidation(() => normalizeAssetRelPath(bad))
  }
  assertThrowsValidation(() => normalizeAssetRelPath(null as unknown as string))

  for (const [inp, exp] of [
    ['架构图   (1).png', '架构图 (1).png'], ['../../evil/photo.png', 'photo.png'], ['C:\\Users\\alice\\shot.jpg', 'shot.jpg'],
    ['a<b>c:d"e|f?g*h.png', 'abcdefgh.png'], ['...hidden.png', 'hidden.png'], ['CON.png', 'file-CON.png'], ['nul', 'file-nul'],
    ['LPT9.tar.gz', 'file-LPT9.tar.gz'], ['com1.txt', 'file-com1.txt'], ['', 'attachment.bin'], ['   ', 'attachment.bin'],
    ['...', 'attachment.bin'], ['///', 'attachment.bin'], ['<>:"|?*', 'attachment.bin'], ['preview.md.png', 'preview.md.png'],
  ] as const) assert.equal(sanitizeAssetFilename(inp), exp)
  const bounded = sanitizeAssetFilename(`${'架构设计说明文档'.repeat(20)}.png`)
  assert.ok(bounded.endsWith('.png') && Buffer.byteLength(bounded, 'utf-8') <= 160)
  for (const mdName of ['note.md', 'README.MD', 'dir/note.md', 'note.md.', 'note.md   ', '.md']) assertThrowsValidation(() => sanitizeAssetFilename(mdName))

  for (const [n, a, exp] of [
    ['inbox/2026-12/note.md', 'assets/2026-12/pic.png', '../../assets/2026-12/pic.png'],
    ['topics/arch.md', 'assets/2026-12/pic.png', '../assets/2026-12/pic.png'],
    ['readme.md', 'assets/2026-12/pic.png', 'assets/2026-12/pic.png'],
  ] as const) assert.equal(computeRelativeAssetPath(n, a), exp)
  const tricky = 'assets/2026-12/arch (1) #2?100%.png'
  assert.equal(computeRelativeAssetPath('inbox/2026-12/note.md', tricky), '../../assets/2026-12/arch%20%281%29%20%232%3F100%25.png')
  assert.equal(buildRelativeAssetMarkdownLink('inbox/2026-12/note.md', 'assets/2026-12/arch (1).png', 'arch [v1].png', true), '![arch \\[v1\\].png](../../assets/2026-12/arch%20%281%29.png)')
  assert.equal(buildRelativeAssetMarkdownLink('topics/spec.md', 'assets/2026-12/report (final).pdf', 'Q4 [report].pdf', false), '[Q4 \\[report\\].pdf](../assets/2026-12/report%20%28final%29.pdf)')
  assert.equal(buildRelativeAssetMarkdownLink('inbox/2026-12/note.md', 'assets/2026-12/架构图 (1).png', '架构图 (1).png', true), '![架构图 (1).png](../../assets/2026-12/架构图%20%281%29.png)')

  // MIME sniffing + XSS guard (SVG/HTML/XML/JS/CSS/text/unknown -> inlineSafe: false)
  for (const [bytes, filename, mime, inlineSafe] of [
    [PNG_BYTES, 'm.bin', 'image/png', true], [JPEG_BYTES, 'm.bin', 'image/jpeg', true], [GIF89_BYTES, 'a.bin', 'image/gif', true],
    [GIF87_BYTES, 'a.bin', 'image/gif', true], [WEBP_BYTES, 's.bin', 'image/webp', true], [AVIF_BYTES, 'p.bin', 'image/avif', true],
    [PDF_BYTES, 'd.bin', 'application/pdf', true], [MP3_ID3_BYTES, 't.bin', 'audio/mpeg', true], [MP3_FRAME_BYTES, 'r.mp3', 'audio/mpeg', true],
    [OGG_BYTES, 'v.ogg', 'audio/ogg', true], [OGG_BYTES, 'c.ogv', 'video/ogg', true], [WAV_BYTES, 's.bin', 'audio/wav', true],
    [MP4_BYTES, 'v.bin', 'video/mp4', true], [WEBM_BYTES, 'v.bin', 'video/webm', true],
    [SVG_BYTES, 'd.svg', 'image/svg+xml', false], [SVG_BYTES, 'disguised.png', 'image/svg+xml', false],
    [enc('<?xml version="1.0"?><svg></svg>'), 'x.png', 'image/svg+xml', false],
    [HTML_BYTES, 'i.html', 'text/html', false], [HTML_BYTES, 'd.jpg', 'text/html', false],
    [enc('<?xml version="1.0"?><a/>'), 'd.xml', 'application/xml', false],
    [enc('console.log(1)'), 'a.js', 'text/javascript', false], [enc('body { color: red }'), 's.css', 'text/css', false],
    [enc('a,b\n1,2\n'), 't.csv', 'text/csv', false], [enc('hello'), 'n.txt', 'text/plain', false],
    [enc('not a png'), 'fake.png', 'application/octet-stream', false],
  ] as const) assert.deepEqual(sniffAssetMime(bytes, filename), { mime, inlineSafe }, filename)

  // text-primitives
  for (const [np, href, exp] of [
    ['inbox/2026-12/note.md', '../../assets/2026-12/pic.png', 'assets/2026-12/pic.png'],
    ['note.md', './topics/spec%20draft.md', 'topics/spec draft.md'],
    ['topics/overview.md', 'design.md#section', 'topics/design.md'],
    ['topics/overview.md', 'design.md?raw=1', 'topics/design.md'],
    ['topics/overview.md', '../../../escape.md', null], ['topics/overview.md', '..', null],
    ['topics/overview.md', '.hidden/note.md', null], ['topics/overview.md', 'sub/%2ehidden.md', null],
    ['topics/overview.md', 'sub/bad%00name.md', null], ['topics/overview.md', 'sub/%E0%A4%A', null],
    ['topics/overview.md', 'sub\\note.md', null], ['topics/overview.md', 'https://example.com/a.md', null],
    ['topics/overview.md', '/abs/a.md', null], ['topics/overview.md', '#anchor', null], ['topics/overview.md', '   ', null],
  ] as const) assert.equal(resolveRelativeHrefPath(np, href), exp)
  assert.equal(stripMarkdownDestinationTitle('<../assets/a b.png> "title"'), '../assets/a b.png')
  assert.equal(stripMarkdownDestinationTitle('a.png "title"'), 'a.png')
  assert.equal(encodeMarkdownLinkPath('a#b?c%d[e].md'), 'a%23b%3Fc%25d%5Be%5D.md')
  assert.equal(escapeMarkdownLinkLabel('Q4 [report]\nfinal', 'fallback'), 'Q4 \\[report\\] final')
  assert.equal(escapeMarkdownLinkLabel('  \n ', 'fallback'), 'fallback')

  // JSON Schemas strictly English
  let descCount = 0
  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return node.forEach(walk)
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'description') { descCount += 1; assert.ok(typeof v === 'string' && v.trim().length > 0 && !/[\u4e00-\u9fff]/.test(v)) }
      else walk(v)
    }
  }
  for (const s of [LIST_ASSETS_INPUT_SCHEMA, LIST_ASSETS_OUTPUT_SCHEMA, IMPORT_ASSET_INPUT_SCHEMA, IMPORT_ASSET_OUTPUT_SCHEMA, DELETE_ASSET_INPUT_SCHEMA, DELETE_ASSET_OUTPUT_SCHEMA]) walk(s)
  assert.ok(descCount >= 15)
})

test('HTTP download response (RFC 5987, ETag/304, nosniff, forced attachment) and upload stream limit', async () => {
  const zhDisp = buildAssetContentDisposition('架构图 (2026) "v1"\r\n.png', false)
  assert.ok(/^attachment; filename="[^"]+"; filename\*=UTF-8''/.test(zhDisp) && !/[\r\n]/.test(zhDisp))

  const makeStreamRes = (bytes: Uint8Array, mimeType: string, inlineSafe: boolean) => {
    let closed = false
    return {
      res: {
        stream: new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes); c.close() } }),
        headBytes: bytes,
        mimeType,
        inlineSafe,
        size: bytes.byteLength,
        mtimeMs: 1700000000000,
        close: async () => { closed = true },
      },
      wasClosed: () => closed,
    }
  }
  const inlineRes = await buildAssetStreamDownloadResponse(makeStreamRes(PNG_BYTES, 'image/png', true).res, 'assets/2026-12/a.png')
  const etag = inlineRes.headers.get('etag')!
  assert.match(etag, /^"[0-9a-f]{64}"$/)
  assert.deepEqual([inlineRes.status, inlineRes.headers.get('content-type'), inlineRes.headers.get('x-content-type-options'), inlineRes.headers.get('cache-control')], [200, 'image/png', 'nosniff', 'private, no-cache'])
  assert.match(inlineRes.headers.get('content-disposition') ?? '', /^inline;/)
  assert.deepEqual(new Uint8Array(await inlineRes.arrayBuffer()), PNG_BYTES)

  const dlRes = await buildAssetStreamDownloadResponse(makeStreamRes(PNG_BYTES, 'image/png', true).res, 'assets/2026-12/a.png', { download: true })
  assert.equal(dlRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(dlRes.headers.get('content-disposition') ?? '', /^attachment;/)

  for (const inm of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
    const s = makeStreamRes(PNG_BYTES, 'image/png', true)
    const r = await buildAssetStreamDownloadResponse(s.res, 'assets/2026-12/a.png', { ifNoneMatch: inm })
    assert.ok(r.status === 304 && s.wasClosed() && (await r.arrayBuffer()).byteLength === 0)
  }
  assert.equal((await buildAssetStreamDownloadResponse(makeStreamRes(PNG_BYTES, 'image/png', true).res, 'assets/2026-12/a.png', { ifNoneMatch: '"different"' })).status, 200)

  const svgRes = await buildAssetStreamDownloadResponse(makeStreamRes(SVG_BYTES, 'image/svg+xml', false).res, 'assets/2026-12/d.svg', { download: false })
  assert.equal(svgRes.headers.get('content-type'), 'application/octet-stream')
  assert.match(svgRes.headers.get('content-disposition') ?? '', /^attachment;/)

  const gbkCsv = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x31, 0x0a])
  const csvRes = await buildAssetStreamDownloadResponse(makeStreamRes(gbkCsv, 'text/csv', false).res, 'assets/2026-12/报表.csv')
  assert.deepEqual(new Uint8Array(await csvRes.arrayBuffer()), gbkCsv)

  // Streaming upload + fast Content-Length reject + mid-stream abort
  const okStream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(PNG_BYTES.slice(0, 4)); c.enqueue(PNG_BYTES.slice(4)); c.close() } })
  assert.deepEqual(await readAssetUploadStreamWithLimit(new Request('http://localhost/upload', { method: 'POST', body: okStream, duplex: 'half' } as RequestInit), 1024), PNG_BYTES)

  let pulled = 0
  await assertRejectsCode(() => readAssetUploadStreamWithLimit(new Request('http://localhost/upload', {
    method: 'POST', headers: { 'content-length': String(NOTES_MAX_ASSET_BYTES + 1) },
    body: new ReadableStream({ pull(c) { pulled += 1; c.enqueue(new Uint8Array(10)) } }), duplex: 'half',
  } as RequestInit)), 'notes_asset_too_large', 413)
  assert.equal(pulled, 0)

  let chunks = 0; let cancelled = false; const oneMiB = new Uint8Array(1024 * 1024)
  await assertRejectsCode(() => readAssetUploadStreamWithLimit(new Request('http://localhost/upload', {
    method: 'POST', body: new ReadableStream({ pull(c) { chunks += 1; c.enqueue(oneMiB) }, cancel() { cancelled = true } }), duplex: 'half',
  } as RequestInit)), 'notes_asset_too_large', 413)
  assert.ok(cancelled && chunks <= 22)
  assert.equal((await readAssetUploadStreamWithLimit(new Request('http://localhost/upload', { method: 'POST' }))).byteLength, 0)
})

test('Vault asset lifecycle via ScopedNodeFs: allocation, concurrent lock, import, list/delete, symlink attacks, and characterization', async (t) => {
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-vault-')
  const outsideDir = await openNotesTestDir(t, 'helmx-notes-outside-', { 'spec (final).pdf': PDF_BYTES, 'notes.md': '# md', 'secret.png': PNG_BYTES })
  const fs = host.fsFor(vaultDir)
  const lockDeps = host.lockDeps()
  const now = new Date(2026, 11, 3, 9, 30, 0)

  const png = await writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: PNG_BYTES, notePath: 'inbox/2026-12/meeting.md', now }, lockDeps)
  assert.equal(png.path, 'assets/2026-12/20261203-093000-arch (1).png')
  assert.equal(png.markdownLink, '![arch (1).png](../../assets/2026-12/20261203-093000-arch%20%281%29.png)')

  const svg = await writeVaultAssetWithFs(fs, { filename: 'diagram.svg', bytes: SVG_BYTES, notePath: 'topics/arch.md', now }, lockDeps)
  assert.equal(svg.inlineSafe, false)
  assert.equal(svg.markdownLink, '[diagram.svg](../assets/2026-12/20261203-093000-diagram.svg)')

  // Concurrent writes serialized cleanly without overwrite; dangling symlink slot fail-closes 403
  const pngA = new Uint8Array([...PNG_BYTES, 0xaa]); const pngB = new Uint8Array([...PNG_BYTES, 0xbb])
  const [resA, resB] = await Promise.all([
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngA, now }, lockDeps),
    writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: pngB, now }, lockDeps),
  ])
  assert.deepEqual([resA.path, resB.path].sort(), ['assets/2026-12/20261203-093000-arch (1)-2.png', 'assets/2026-12/20261203-093000-arch (1)-3.png'])
  assert.deepEqual((await streamReadAsset(fs, resA.path)).bytes, pngA)
  assert.deepEqual((await streamReadAsset(fs, resB.path)).bytes, pngB)

  await symlink('/nonexistent/dangling', path.join(vaultDir, 'assets/2026-12/20261203-093000-arch (1)-4.png'))
  await assertRejectsCode(() => writeVaultAssetWithFs(fs, { filename: 'arch (1).png', bytes: GIF89_BYTES, now }, lockDeps), 'notes_path_escape', 403)

  // importVaultAssetWithFs + error matrix
  const imported = await importVaultAssetWithFs(fs, { sourcePath: path.join(outsideDir, 'spec (final).pdf'), notePath: 'projects/plan.md', now: new Date(2026, 11, 3, 10, 0, 0) }, lockDeps)
  assert.equal(imported.mime, 'application/pdf')
  assert.equal(imported.markdownLink, '[spec (final).pdf](../assets/2026-12/20261203-100000-spec%20%28final%29.pdf)')
  for (const [inp, code, st] of [
    [{ sourcePath: 'relative/file.png' }, 'validation_error', 400], [{ sourcePath: outsideDir }, 'validation_error', 400],
    [{ sourcePath: path.join(outsideDir, 'missing.png') }, 'not_found', 404], [{ sourcePath: path.join(outsideDir, 'notes.md') }, 'validation_error', 400],
    [{ sourcePath: path.join(outsideDir, 'spec (final).pdf'), filename: 'renamed.md' }, 'validation_error', 400],
  ] as const) await assertRejectsCode(() => importVaultAssetWithFs(fs, inp, lockDeps), code, st)

  // Security: hidden files, .md in assets/, symlink leaves & escaping month dir
  await writeTestFiles(vaultDir, { 'assets/2026-12/.secret.png': PNG_BYTES, 'assets/2026-12/stray.md': '# stray', 'inbox/private.txt': 'private' })
  await symlink(path.join(outsideDir, 'secret.png'), path.join(vaultDir, 'assets/2026-12/escape.png'))
  await symlink(path.join(vaultDir, 'inbox/private.txt'), path.join(vaultDir, 'assets/2026-12/sibling-escape.txt'))
  await symlink(path.join(vaultDir, ...png.path.split('/')), path.join(vaultDir, 'assets/2026-12/internal-link.png'))
  await utimes(path.join(vaultDir, ...imported.path.split('/')), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))

  const listed = await listVaultAssetsWithFs(fs, host.scanNodeTree)
  assert.equal(listed[0]?.path, imported.path)
  for (const bad of ['.secret.png', '.md', 'escape.png', 'sibling-escape.txt']) assert.ok(!listed.some((i) => i.path.includes(bad)))
  const ac = new AbortController(); ac.abort()
  assert.deepEqual(await listVaultAssetsWithFs(fs, host.scanNodeTree, { signal: ac.signal }), [])

  for (const [rel, code, st] of [
    ['assets/2026-12/escape.png', 'notes_path_escape', 403], ['assets/2026-12/sibling-escape.txt', 'notes_path_escape', 403],
    ['assets/2026-12/internal-link.png', 'notes_path_escape', 403], ['inbox/private.txt', 'validation_error', 400],
    ['assets/2026-12/missing.png', 'not_found', 404],
  ] as const) await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, rel), code, st)

  await symlink(outsideDir, path.join(vaultDir, 'assets/2027-01'))
  await assertRejectsCode(() => writeVaultAssetWithFs(fs, { filename: 'pwn.png', bytes: PNG_BYTES, now: new Date(2027, 0, 15) }, lockDeps), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/2026-12/escape.png', lockDeps), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, 'assets/2026-12/internal-link.png', lockDeps), 'notes_path_escape', 403)
  assert.equal(existsSync(path.join(outsideDir, 'secret.png')), true)

  assert.deepEqual(await deleteVaultAssetWithFs(fs, svg.path, lockDeps), { path: svg.path, deleted: true })
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, svg.path, lockDeps), 'not_found', 404)

  // A directory alias must not turn other Vault files into authorized assets.
  const dirVault = await openNotesTestDir(t, 'helmx-notes-dirsym-', { 'inbox/private.txt': 'priv', '.obsidian/ws.json': '{"h":true}' })
  const dirOut = await openNotesTestDir(t, 'helmx-notes-dirsym-out-', { 'leak.png': PNG_BYTES })
  await mkdir(path.join(dirVault, 'assets/2026-12'), { recursive: true })
  await symlink(path.join(dirVault, 'inbox'), path.join(dirVault, 'assets/link-inbox'))
  await symlink(path.join(dirVault, '.obsidian'), path.join(dirVault, 'assets/link-hidden'))
  await symlink(dirOut, path.join(dirVault, 'assets/link-outside'))
  const dfs = host.fsFor(dirVault)
  await assertRejectsCode(() => openVaultAssetStreamWithFs(dfs, 'assets/link-outside/leak.png'), 'notes_path_escape', 403)
  await assertRejectsCode(() => deleteVaultAssetWithFs(dfs, 'assets/link-outside/leak.png', lockDeps, { force: true }), 'notes_path_escape', 403)
  assert.deepEqual(await readdir(dirOut), ['leak.png'])
  for (const path of ['assets/link-inbox/private.txt', 'assets/link-hidden/ws.json']) {
    await assertRejectsCode(() => streamReadAsset(dfs, path), 'notes_path_escape', 403)
    await assertRejectsCode(() => deleteVaultAssetWithFs(dfs, path, lockDeps, { force: true }), 'notes_path_escape', 403)
  }
  await rm(path.join(dirVault, 'assets'), { recursive: true, force: true })
  await symlink(path.join(dirVault, '.obsidian'), path.join(dirVault, 'assets'))
  await assertRejectsCode(() => listVaultAssetsWithFs(dfs, host.scanNodeTree), 'notes_path_escape', 403)
})

test('asset-refs, VaultAssetBlobCache (evict + multi-vault), orphan protection, and external vault allowAnyVaultFolder', async (t) => {
  const md = [
    '# Guide', '', 'Inline ![Diagram](../assets/2026-12/diag.png) and [Spec](../assets/2026-12/spec%20%281%29.pdf).',
    'Ref [ref-doc] and <img src="../assets/2026-12/html-shot.png" alt="shot">',
    '[Read PDF](../assets/2026-12/download.zip) <a href="../assets/2026-12/archive.tar">tar</a>.',
    '```markdown', '![Ignored](../assets/2026-12/in-fence.png)', '[ref-code]: ../assets/2026-12/in-fence-ref.png', '```',
    '`![IgnoredInline](../assets/2026-12/in-code.png)`', '[ref-doc]: ../assets/2026-12/ref-target.png',
  ].join('\n')
  const expected = ['assets/2026-12/diag.png', 'assets/2026-12/spec (1).pdf', 'assets/2026-12/html-shot.png', 'assets/2026-12/download.zip', 'assets/2026-12/archive.tar', 'assets/2026-12/ref-target.png']
  assert.deepEqual(extractNoteAssetReferences('topics/guide.md', md).map((r) => r.assetPath), expected)
  assert.deepEqual(extractAllNoteAssetPaths('topics/guide.md', md), expected)
  const r1 = removeAssetReferencesFromMarkdown('topics/guide.md', md, 'assets/2026-12/diag.png')
  assert.ok(r1.removedCount === 1 && !r1.markdown.includes('diag.png') && r1.markdown.includes('spec%20%281%29.pdf'))
  const r2 = removeAssetReferencesFromMarkdown('topics/guide.md', r1.markdown, 'assets/2026-12/ref-target.png')
  assert.ok(r2.removedCount === 1 && !r2.markdown.includes('[ref-doc]:') && r2.markdown.includes('in-fence.png'))
  assert.equal(removeAssetReferencesFromMarkdown('topics/guide.md', 'Before ![img](../assets/2026-12/diag.png) after\n\n\nSecond', 'assets/2026-12/diag.png').markdown, 'Before after\n\n\nSecond')

  // VaultAssetBlobCache: evict aborts inflight + revokes URL; multi-vault isolation
  const revoked: string[] = []; const urls: string[] = []; let seq = 0; let aborted = false
  const cache = new VaultAssetBlobCache((routePath, init) => {
    urls.push(routePath)
    if (routePath.includes('slow.png')) return new Promise((_r, rej) => { init?.signal?.addEventListener('abort', () => { aborted = true; rej(new DOMException('Aborted', 'AbortError')) }) })
    return Promise.resolve(new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }))
  }, { createObjectURL: () => `blob:t-${++seq}`, revokeObjectURL: (u) => { revoked.push(u) } })
  assert.ok(await cache.acquire('assets/2026-12/fast.png'))
  const slow = cache.acquire('assets/2026-12/slow.png')
  await Promise.resolve()
  cache.evict('assets/2026-12/fast.png'); cache.evict('assets/2026-12/slow.png')
  assert.ok(cache.size === 0 && aborted && (await slow) === null && revoked[0] === 'blob:t-1')
  urls.length = 0
  const b1 = await cache.acquire('assets/2026-12/pic.png', undefined, 'default')
  const b2 = await cache.acquire('assets/2026-12/pic.png', undefined, 'work')
  assert.ok(b1 && b2 && b1.url !== b2.url)
  assert.deepEqual(urls, ['/assets?path=assets%2F2026-12%2Fpic.png', '/assets?path=assets%2F2026-12%2Fpic.png&vault=work'])
  b1.release(); b2.release(); cache.disposeAll()

  // Orphan protection, incomplete scan guard, symlink note leaf refusal, and allowAnyVaultFolder
  const host = await openNotesFsHost(t)
  const vaultDir = await openNotesTestDir(t, 'helmx-notes-refs-', { 'images/diagram.png': PNG_BYTES, '.hidden/secret.png': PNG_BYTES, 'images/note.md': '# md' })
  const outDir = await openNotesTestDir(t, 'helmx-notes-refs-out-', { 'leak.png': PNG_BYTES })
  await symlink(path.join(outDir, 'leak.png'), path.join(vaultDir, 'images/escape.png'))
  const fs = host.fsFor(vaultDir); const lockDeps = host.lockDeps()

  await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, 'images/diagram.png'), 'validation_error', 400)
  assert.deepEqual((await streamReadAsset(fs, 'images/diagram.png', { allowAnyVaultFolder: true })).bytes, PNG_BYTES)
  for (const [rel, code, st] of [['.hidden/secret.png', 'validation_error', 400], ['images/note.md', 'validation_error', 400], ['images/escape.png', 'notes_path_escape', 403]] as const) {
    await assertRejectsCode(() => openVaultAssetStreamWithFs(fs, rel, { allowAnyVaultFolder: true }), code, st)
  }

  const orphan = await writeVaultAssetWithFs(fs, { filename: 'orphan.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 0) }, lockDeps)
  const shared = await writeVaultAssetWithFs(fs, { filename: 'shared.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 5) }, lockDeps)
  const rawHeld = await writeVaultAssetWithFs(fs, { filename: 'raw.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 10) }, lockDeps)
  const excluded = await writeVaultAssetWithFs(fs, { filename: 'excluded.png', bytes: PNG_BYTES, now: new Date(2026, 11, 3, 9, 15) }, lockDeps)
  await writeTestFiles(vaultDir, {
    'topics/note-a.md': `# A\n![O](../${orphan.path})\n![S](../${shared.path})\n![E](../${excluded.path})\n![M](../assets/2026-12/missing.png)\n`,
    'topics/note-b.md': `# B\n<img src="../${shared.path}">\n`,
    'inbox/note-c.md': `# C\n---\n### 原始记录\n[raw]: ../${rawHeld.path}\n`,
  })
  const queried = await queryVaultAssetsWithFs(fs, host.scanNodeTree, { notePath: 'topics/note-a.md', includeReferences: true })
  assert.ok(sameRealPath(queried.vaultDir, vaultDir) && queried.referenceScanComplete)
  assert.deepEqual(queried.assets.map((a) => ({ path: a.path, exists: a.existsOnDisk, refs: a.referencedBy })), [
    { path: orphan.path, exists: true, refs: ['topics/note-a.md'] },
    { path: shared.path, exists: true, refs: ['topics/note-a.md', 'topics/note-b.md'] },
    { path: excluded.path, exists: true, refs: ['topics/note-a.md'] },
    { path: 'assets/2026-12/missing.png', exists: false, refs: ['topics/note-a.md'] },
  ])
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, rawHeld.path, lockDeps), 'notes_asset_in_use', 409)
  assert.equal((await deleteVaultAssetWithFs(fs, rawHeld.path, lockDeps, { force: true })).deleted, true)

  const noteDeps: DeleteVaultNoteWithFsDeps = { withTargetLock: host.withTargetLock, deleteAsset: (p) => deleteVaultAssetWithinVaultLockWithFs(fs, p), normalizeAssetPath: normalizeAssetRelPath }
  const delA = await deleteVaultNoteWithFs(fs, 'topics/note-a.md', noteDeps, { deleteOrphanAssets: true, excludeAssets: [excluded.path] })
  assert.deepEqual(delA.deletedAssets, [orphan.path])
  assert.deepEqual(delA.retainedAssets, [
    { path: shared.path, reason: 'referenced_by_other_notes', referencedBy: ['topics/note-b.md'] },
    { path: excluded.path, reason: 'excluded' },
    { path: 'assets/2026-12/missing.png', reason: 'not_found' },
  ])

  // Incomplete scan (>1MiB note) blocks auto-deletion; symlink note leaf refused 403
  await writeTestFiles(vaultDir, { 'topics/huge.md': 'x'.repeat(NOTES_MAX_FILE_BYTES + 16), 'topics/only-ex.md': `![Ex](../${excluded.path})\n` })
  const scanInc = await scanVaultAssetReferencesWithFs(fs)
  assert.deepEqual({ complete: scanInc.scanComplete, skipped: scanInc.skippedNoteCount }, { complete: false, skipped: 1 })
  await assertRejectsCode(() => deleteVaultAssetWithFs(fs, excluded.path, lockDeps), 'notes_asset_in_use', 409)
  const delInc = await deleteVaultNoteWithFs(fs, 'topics/only-ex.md', noteDeps, { deleteOrphanAssets: true })
  assert.deepEqual(delInc.retainedAssets, [{ path: excluded.path, reason: 'reference_scan_incomplete' }])
  await symlink(path.join(vaultDir, 'topics/note-b.md'), path.join(vaultDir, 'topics/linked.md'))
  await assertRejectsCode(() => deleteVaultNoteWithFs(fs, 'topics/linked.md', noteDeps), 'notes_path_escape', 403)
  assert.equal(existsSync(path.join(vaultDir, 'topics/note-b.md')), true)
})

test('releasing an evicted image cannot revoke the replacement still displayed under the same path', async () => {
  const revoked: string[] = []
  let seq = 0
  const cache = new VaultAssetBlobCache(async () => new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } }), {
    maxIdleEntries: 0, createObjectURL: () => `blob:${++seq}`, revokeObjectURL: url => revoked.push(url),
  })
  const path = 'assets/image.png'
  const previous = await cache.acquire(path)
  cache.evict(path)
  const current = await cache.acquire(path)
  assert.ok(previous && current)
  previous.release()
  assert.deepEqual(revoked, ['blob:1'])
  current.release()
  assert.deepEqual(revoked, ['blob:1', 'blob:2'])
})

test('note attachment inspection bounds open streams and retains reference order', async t => {
  const host = await openNotesFsHost(t)
  const paths = Array.from({ length: FS_CONCURRENT_READS * 3 }, (_, i) => `assets/${i}.png`)
  const root = await openNotesTestDir(t, 'helmx-asset-batch-', {
    'a.md': paths.map(path => `![image](${path})`).join('\n'),
    ...Object.fromEntries(paths.map(path => [path, PNG_BYTES])),
  })
  const fs = host.fsFor(root)
  const open = fs.openBinaryStream.bind(fs)
  let active = 0, peak = 0
  // Every opener waits until the pool is saturated (bounded, so a lower limit still fails the peak assertion):
  // otherwise the peak depends on the order in which closers and late starters are scheduled under load.
  const saturated = deferred<void>()
  fs.openBinaryStream = async (path, options) => {
    peak = Math.max(peak, ++active)
    if (active >= FS_CONCURRENT_READS) saturated.resolve()
    await Promise.race([saturated.promise, setTimeout(2_000, undefined, { ref: false })])
    const stream = await open(path, options)
    return { ...stream, async close() {
      await stream.close()
      active--
    } }
  }
  const { assets } = await queryVaultAssetsWithFs(fs, host.scanNodeTree, { notePath: 'a.md' })
  assert.deepEqual(assets.map(a => a.path), paths)
  assert.equal(active, 0)
  assert.equal(peak, FS_CONCURRENT_READS)
})
