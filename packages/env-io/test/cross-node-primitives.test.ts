import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import * as protocol from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import {
  buildSafeContentDisposition, createKeyedMutex, isInlineSafeMime, KeyedAsyncMutex,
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

test('createKeyedMutex serializes same key FIFO, runs distinct keys concurrently, and drains', async () => {
  const queue = createKeyedMutex<number>()
  const log: string[] = []
  const firstGate = deferred<void>()

  const p1 = queue.run(1, async () => {
    log.push('1a:start')
    await firstGate.promise
    log.push('1a:end')
    return 'a'
  })
  const p2 = queue.run(1, async () => {
    log.push('1b')
    return 'b'
  })
  const p3 = queue.run(2, async () => {
    log.push('2a')
    return 'c'
  })

  await p3
  assert.deepEqual(log, ['1a:start', '2a'])
  firstGate.resolve()
  assert.equal(await p1, 'a')
  assert.equal(await p2, 'b')
  assert.deepEqual(log, ['1a:start', '2a', '1a:end', '1b'])

  const hold = deferred<void>()
  const failed = queue.run(3, async () => { await hold.promise; throw new Error('failed') })
  const drained = queue.drain()
  const late = queue.run(3, async () => { log.push('late') })
  await queue.run(4, async () => { log.push('independent') })
  assert.equal(log.at(-1), 'independent')
  assert.ok(!log.includes('late'))
  hold.resolve()
  await assert.rejects(failed, /failed/)
  await drained
  await late
  assert.equal(log.at(-1), 'late')
  assert.equal(queue.size, 0)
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

test('binary MIME and content disposition exports share the protocol implementation', () => {
  assert.equal(sniffBinaryMime, protocol.sniffBinaryMime)
  assert.equal(isInlineSafeMime, protocol.isInlineSafeMime)
  assert.equal(buildSafeContentDisposition, protocol.buildSafeContentDisposition)
})
