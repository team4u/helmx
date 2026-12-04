/**
 * Unit tests for `@helmx/env-io` cross-node primitives:
 * - `scanLocalDirectoryTree`: bounded BFS, hidden & ignoreDirs filtering, case-insensitive extensions,
 *   symlink skipping, POSIX `/` normalization, `maxEntries` truncation, error handling & abort;
 * - `KeyedAsyncMutex`: FIFO per-key serialization, cross-key parallelism, abort while queued,
 *   non-reentrancy rejection, self-cleaning queue map;
 * - `sniffBinaryMime`, `isInlineSafeMime`, `buildSafeContentDisposition`: magic-byte sniffing,
 *   XSS active markup blocking, extension fallbacks, RFC 5987 Unicode header encoding.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  buildSafeContentDisposition,
  isInlineSafeMime,
  KeyedAsyncMutex,
  scanLocalDirectoryTree,
  sniffBinaryMime,
} from '../src/index.js'

test('scanLocalDirectoryTree: bounded BFS, ignoreHidden, ignoreDirs, extensions, symlinks, and maxEntries cap', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-tree-scan-')
  await mkdir(path.join(root, 'a', 'nested'), { recursive: true })
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(path.join(root, '.git', 'objects'), { recursive: true })
  await mkdir(path.join(root, 'external-target'), { recursive: true })

  await writeFile(path.join(root, 'readme.md'), '# hello\n', 'utf8')
  await writeFile(path.join(root, 'a', 'doc.MD'), 'upper ext', 'utf8')
  await writeFile(path.join(root, 'a', 'nested', 'notes.txt'), 'text', 'utf8')
  await writeFile(path.join(root, 'a', 'data.json'), '{}', 'utf8')
  await writeFile(path.join(root, '.hidden.md'), 'secret', 'utf8')
  await writeFile(path.join(root, 'node_modules', 'pkg', 'index.md'), 'ignored', 'utf8')
  await writeFile(path.join(root, '.git', 'objects', 'pack.md'), 'ignored git', 'utf8')
  await writeFile(path.join(root, 'external-target', 'escape.md'), 'outside', 'utf8')

  // File & directory symlinks inside the tree must be safely skipped (never followed).
  await symlink(path.join(root, 'readme.md'), path.join(root, 'link-file.md'))
  await symlink(path.join(root, 'external-target'), path.join(root, 'link-dir'))
  await symlink(path.join(root, 'missing-target'), path.join(root, 'broken-link.md'))

  const full = await scanLocalDirectoryTree(root, { ignoreDirs: ['node_modules', 'external-target'] })
  assert.ok(full.ok)
  assert.equal(full.value.truncated, false)
  assert.deepEqual(
    full.value.entries.map((e) => e.relPath),
    ['readme.md', 'a/data.json', 'a/doc.MD', 'a/nested/notes.txt'],
  )
  for (const entry of full.value.entries) {
    assert.ok(!entry.relPath.includes('\\'), 'relPath must be POSIX / normalized')
    assert.ok(entry.size > 0)
    assert.ok(entry.mtimeMs > 0)
  }

  // Case-insensitive extension filter (accepts with or without leading dot).
  const mdAndTxt = await scanLocalDirectoryTree(root, {
    ignoreDirs: ['node_modules', 'external-target'],
    extensions: ['.md', 'TXT'],
  })
  assert.ok(mdAndTxt.ok)
  assert.deepEqual(
    mdAndTxt.value.entries.map((e) => e.relPath),
    ['readme.md', 'a/doc.MD', 'a/nested/notes.txt'],
  )

  // ignoreHidden: false includes hidden files (while still respecting ignoreDirs).
  const withHidden = await scanLocalDirectoryTree(root, {
    ignoreHidden: false,
    ignoreDirs: ['node_modules', '.git', 'external-target'],
    extensions: ['.md'],
  })
  assert.ok(withHidden.ok)
  assert.deepEqual(
    withHidden.value.entries.map((e) => e.relPath),
    ['.hidden.md', 'readme.md', 'a/doc.MD'],
  )

  // maxEntries cap truncates cleanly.
  const capped = await scanLocalDirectoryTree(root, {
    ignoreDirs: ['node_modules', 'external-target'],
    maxEntries: 2,
  })
  assert.ok(capped.ok)
  assert.equal(capped.value.truncated, true)
  assert.equal(capped.value.entries.length, 2)

  // Error paths: missing dir, regular file, pre-aborted signal.
  const missing = await scanLocalDirectoryTree(path.join(root, 'does-not-exist'))
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not_found')

  const notDir = await scanLocalDirectoryTree(path.join(root, 'readme.md'))
  assert.equal(notDir.ok, false)
  assert.equal(notDir.error.code, 'not_directory')

  const ac = new AbortController()
  ac.abort()
  const aborted = await scanLocalDirectoryTree(root, { signal: ac.signal })
  assert.equal(aborted.ok, false)
  assert.equal(aborted.error.code, 'aborted')
})

test('KeyedAsyncMutex: FIFO per-key serialization, cross-key parallelism, queued abort, re-entrancy guard, and cleanup', { timeout: 60_000 }, async () => {
  const mutex = new KeyedAsyncMutex()
  const order: string[] = []
  const gate1 = deferred<void>()
  const gate2 = deferred<void>()

  const p1 = mutex.withLock('node-a\0/docs/a.md', async () => {
    order.push('a1-start')
    await gate1.promise
    order.push('a1-end')
    return 1
  })

  // Unrelated key runs concurrently while key A is held.
  const pOther = mutex.withLock('node-b\0/docs/a.md', async () => {
    order.push('b-run')
    return 'b'
  })

  const ac = new AbortController()
  const pAborted = mutex.withLock(
    'node-a\0/docs/a.md',
    async () => {
      order.push('a-aborted-should-not-run')
    },
    ac.signal,
  )

  const p2 = mutex.withLock('node-a\0/docs/a.md', async () => {
    order.push('a2-start')
    await gate2.promise
    order.push('a2-end')
    return 2
  })

  assert.equal(await pOther, 'b')
  assert.deepEqual(order, ['a1-start', 'b-run'])

  // Abort queued waiter immediately without blocking p2 or releasing p1's lock.
  ac.abort()
  await assert.rejects(pAborted, (err: unknown) => (err as { name?: string })?.name === 'AbortError')
  assert.deepEqual(order, ['a1-start', 'b-run'])

  gate1.resolve()
  assert.equal(await p1, 1)
  gate2.resolve()
  assert.equal(await p2, 2)
  assert.deepEqual(order, ['a1-start', 'b-run', 'a1-end', 'a2-start', 'a2-end'])

  // Re-entrancy on same key fails explicitly instead of deadlocking.
  await mutex.withLock('reentrant-key', async () => {
    await assert.rejects(
      () => mutex.withLock('reentrant-key', async () => 'boom'),
      (err: unknown) => (err as { code?: string })?.code === 'lock_reentrant',
    )
  })

  // Queue map self-cleans after tail settles.
  await new Promise((r) => setImmediate(r))
  assert.equal(mutex.size, 0)
})

test('sniffBinaryMime, isInlineSafeMime, and buildSafeContentDisposition: magic-byte allowlist, XSS blocking, and RFC 5987', { timeout: 60_000 }, () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])
  const gif = new TextEncoder().encode('GIF89a...')
  const webp = new TextEncoder().encode('RIFF1234WEBP....')
  const pdf = new TextEncoder().encode('%PDF-1.7\n')
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const htmlBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>')])

  assert.deepEqual(sniffBinaryMime(png, 'pic.bin'), { mime: 'image/png', inlineSafe: true })
  assert.deepEqual(sniffBinaryMime(jpeg, 'photo.jpg'), { mime: 'image/jpeg', inlineSafe: true })
  assert.deepEqual(sniffBinaryMime(gif, 'anim.gif'), { mime: 'image/gif', inlineSafe: true })
  assert.deepEqual(sniffBinaryMime(webp, 'img.webp'), { mime: 'image/webp', inlineSafe: true })
  assert.deepEqual(sniffBinaryMime(pdf, 'doc.pdf'), { mime: 'application/pdf', inlineSafe: true })

  // Active markup behind spoofed extensions MUST NEVER be inlineSafe.
  assert.deepEqual(sniffBinaryMime(svg, 'disguised.png'), { mime: 'image/svg+xml', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(htmlBom, 'disguised.jpg'), { mime: 'text/html', inlineSafe: false })
  assert.deepEqual(sniffBinaryMime(new TextEncoder().encode('not-a-png'), 'fake.png'), {
    mime: 'application/octet-stream',
    inlineSafe: false,
  })
  assert.deepEqual(sniffBinaryMime(new TextEncoder().encode('a,b\n1,2'), 'table.csv'), {
    mime: 'text/csv',
    inlineSafe: false,
  })

  assert.equal(isInlineSafeMime('image/png'), true)
  assert.equal(isInlineSafeMime('application/pdf; charset=binary'), true)
  assert.equal(isInlineSafeMime('audio/mpeg'), true)
  assert.equal(isInlineSafeMime('image/svg+xml'), false)
  assert.equal(isInlineSafeMime('text/html'), false)

  const header = buildSafeContentDisposition('报告 "final";\n.png', true)
  assert.ok(header.startsWith('inline; filename='))
  assert.ok(header.includes("filename*=UTF-8''"))
  // Must be pure ASCII ByteString safe for Fetch Headers.
  assert.doesNotThrow(() => new Headers({ 'content-disposition': header }))

  const attachHeader = buildSafeContentDisposition('evil.svg', false)
  assert.ok(attachHeader.startsWith('attachment; filename="evil.svg"'))
})
