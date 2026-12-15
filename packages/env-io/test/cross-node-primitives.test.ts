import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  buildSafeContentDisposition, isInlineSafeMime, KeyedAsyncMutex,
  scanLocalDirectoryTree, sniffBinaryMime,
} from '../src/index.js'

test('scanLocalDirectoryTree: bounded BFS, ignoreHidden, ignoreDirs, extensions, symlinks, and maxEntries cap', async (t) => {
  const root = useTempDir(t, 'helmx-tree-scan-')
  await Promise.all(['a/nested', 'node_modules/pkg', '.git/objects', 'external-target'].map((d) => mkdir(path.join(root, d), { recursive: true })))
  await Promise.all([
    ['readme.md', '# hello\n'], ['a/doc.MD', 'upper ext'], ['a/nested/notes.txt', 'text'],
    ['a/data.json', '{}'], ['.hidden.md', 'secret'], ['node_modules/pkg/index.md', 'ignored'],
    ['.git/objects/pack.md', 'ignored git'], ['external-target/escape.md', 'outside'],
  ].map(([rel, body]) => writeFile(path.join(root, rel!), body!, 'utf8')))
  await Promise.all([
    symlink(path.join(root, 'readme.md'), path.join(root, 'link-file.md')),
    symlink(path.join(root, 'external-target'), path.join(root, 'link-dir')),
    symlink(path.join(root, 'missing-target'), path.join(root, 'broken-link.md')),
  ])

  const ignoreDirs = ['node_modules', 'external-target']
  const full = await scanLocalDirectoryTree(root, { ignoreDirs })
  assert.ok(full.ok && !full.value.truncated)
  assert.deepEqual(full.value.entries.map((e) => e.relPath), ['readme.md', 'a/data.json', 'a/doc.MD', 'a/nested/notes.txt'])
  for (const e of full.value.entries) assert.ok(!e.relPath.includes('\\') && e.size > 0 && e.mtimeMs > 0)

  const mdAndTxt = await scanLocalDirectoryTree(root, { ignoreDirs, extensions: ['.md', 'TXT'] })
  assert.ok(mdAndTxt.ok)
  assert.deepEqual(mdAndTxt.value.entries.map((e) => e.relPath), ['readme.md', 'a/doc.MD', 'a/nested/notes.txt'])

  const withHidden = await scanLocalDirectoryTree(root, { ignoreHidden: false, ignoreDirs: ['node_modules', '.git', 'external-target'], extensions: ['.md'] })
  assert.ok(withHidden.ok)
  assert.deepEqual(withHidden.value.entries.map((e) => e.relPath), ['.hidden.md', 'readme.md', 'a/doc.MD'])

  const capped = await scanLocalDirectoryTree(root, { ignoreDirs, maxEntries: 2 })
  assert.ok(capped.ok && capped.value.truncated && capped.value.entries.length === 2)

  const ac = new AbortController()
  ac.abort()
  for (const [target, opts, code] of [
    [path.join(root, 'does-not-exist'), undefined, 'not_found'],
    [path.join(root, 'readme.md'), undefined, 'not_directory'],
    [root, { signal: ac.signal }, 'aborted'],
  ] as const) {
    const res = await scanLocalDirectoryTree(target, opts)
    assert.ok(!res.ok && res.error.code === code)
  }
})

test('KeyedAsyncMutex: FIFO per-key serialization, cross-key parallelism, queued abort, re-entrancy guard, and cleanup', async () => {
  const mutex = new KeyedAsyncMutex()
  const order: string[] = []
  const [gate1, gate2] = [deferred<void>(), deferred<void>()]

  const p1 = mutex.withLock('node-a\0/docs/a.md', async () => { order.push('a1-start'); await gate1.promise; order.push('a1-end'); return 1 })
  const pOther = mutex.withLock('node-b\0/docs/a.md', async () => { order.push('b-run'); return 'b' })
  const ac = new AbortController()
  const pAborted = mutex.withLock('node-a\0/docs/a.md', async () => { order.push('a-aborted-should-not-run') }, ac.signal)
  const p2 = mutex.withLock('node-a\0/docs/a.md', async () => { order.push('a2-start'); await gate2.promise; order.push('a2-end'); return 2 })

  assert.equal(await pOther, 'b')
  assert.deepEqual(order, ['a1-start', 'b-run'])

  ac.abort()
  await assert.rejects(pAborted, (e: unknown) => (e as { name?: string })?.name === 'AbortError')
  assert.deepEqual(order, ['a1-start', 'b-run'])

  gate1.resolve()
  assert.equal(await p1, 1)
  gate2.resolve()
  assert.equal(await p2, 2)
  assert.deepEqual(order, ['a1-start', 'b-run', 'a1-end', 'a2-start', 'a2-end'])

  await mutex.withLock('reentrant-key', async () => {
    await assert.rejects(() => mutex.withLock('reentrant-key', async () => 'boom'), (e: unknown) => (e as { code?: string })?.code === 'lock_reentrant')
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(mutex.size, 0)
})

test('sniffBinaryMime, isInlineSafeMime, and buildSafeContentDisposition: magic-byte allowlist, XSS blocking, and RFC 5987', () => {
  const enc = new TextEncoder()
  const cases: Array<[Uint8Array, string, { mime: string; inlineSafe: boolean }]> = [
    [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), 'pic.bin', { mime: 'image/png', inlineSafe: true }],
    [new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'photo.jpg', { mime: 'image/jpeg', inlineSafe: true }],
    [enc.encode('GIF89a...'), 'anim.gif', { mime: 'image/gif', inlineSafe: true }],
    [enc.encode('RIFF1234WEBP....'), 'img.webp', { mime: 'image/webp', inlineSafe: true }],
    [enc.encode('%PDF-1.7\n'), 'doc.pdf', { mime: 'application/pdf', inlineSafe: true }],
    [enc.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'disguised.png', { mime: 'image/svg+xml', inlineSafe: false }],
    [new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('<!DOCTYPE html><script>alert(1)</script>')]), 'disguised.jpg', { mime: 'text/html', inlineSafe: false }],
    [enc.encode('not-a-png'), 'fake.png', { mime: 'application/octet-stream', inlineSafe: false }],
    [enc.encode('a,b\n1,2'), 'table.csv', { mime: 'text/csv', inlineSafe: false }],
  ]
  for (const [bytes, name, expected] of cases) assert.deepEqual(sniffBinaryMime(bytes, name), expected)

  for (const [mime, safe] of [
    ['image/png', true], ['application/pdf; charset=binary', true], ['audio/mpeg', true],
    ['image/svg+xml', false], ['text/html', false],
  ] as const) {
    assert.equal(isInlineSafeMime(mime), safe)
  }

  const header = buildSafeContentDisposition('报告 "final";\n.png', true)
  assert.ok(header.startsWith('inline; filename=') && header.includes("filename*=UTF-8''"))
  assert.doesNotThrow(() => new Headers({ 'content-disposition': header }))
  assert.ok(buildSafeContentDisposition('evil.svg', false).startsWith('attachment; filename="evil.svg"'))
})
