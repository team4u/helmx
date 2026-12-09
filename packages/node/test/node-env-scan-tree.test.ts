/**
 * Unit tests for `NodeEnvRpcServer.envScanTree`:
 * - Single-RPC bounded directory tree snapshot on the node;
 * - Filtering (`ignoreDirs`, `ignoreHidden`, `extensions`, `maxEntries`) and symlink safety;
 * - Strict RPC boundary validation (unknown fields, NUL/empty path, invalid `maxEntries`).
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { useTempDir } from '@helmx/test-kit/node'
import { createNodeEnvRpcServer } from '../src/daemon/env-rpc-server.js'

test('envScanTree RPC: scans nested tree in one call, respects filters/cap, skips symlinks, validates boundary', async (t) => {
  const root = useTempDir(t, 'helmx-node-scan-tree-')
  await mkdir(path.join(root, 'notes', 'daily'), { recursive: true })
  await mkdir(path.join(root, 'empty-folder', 'nested'), { recursive: true })
  await mkdir(path.join(root, 'ignored-dir'), { recursive: true })
  await mkdir(path.join(root, '.hidden-dir'), { recursive: true })

  await writeFile(path.join(root, 'index.md'), 'root note', 'utf8')
  await writeFile(path.join(root, 'notes', 'daily', '2026.md'), 'daily note', 'utf8')
  await writeFile(path.join(root, 'notes', 'pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
  await writeFile(path.join(root, 'ignored-dir', 'skip.md'), 'skip', 'utf8')
  await writeFile(path.join(root, '.hidden-dir', 'secret.md'), 'hidden', 'utf8')
  await symlink(path.join(root, 'index.md'), path.join(root, 'sym.md'))

  const server = createNodeEnvRpcServer({ defaultCwd: root })
  t.onTestFinished(async () => {
    await server.dispose()
  })

  const res = await server.envScanTree!({
    path: root,
    ignoreDirs: ['ignored-dir'],
    extensions: ['.md'],
    includeDirs: true,
  })
  assert.ok(res.ok)
  assert.equal(res.value.truncated, false)
  assert.deepEqual(
    res.value.entries.map((e) => e.relPath),
    ['index.md', 'notes/daily/2026.md'],
  )
  assert.deepEqual(res.value.dirs, ['empty-folder', 'notes', 'empty-folder/nested', 'notes/daily'])

  const capped = await server.envScanTree!({
    path: root,
    ignoreDirs: ['ignored-dir'],
    maxEntries: 2,
  })
  assert.ok(capped.ok)
  assert.equal(capped.value.truncated, true)
  assert.equal(capped.value.entries.length, 2)

  // Missing directory -> not_found; file -> not_directory.
  const missing = await server.envScanTree!({ path: path.join(root, 'nope') })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not_found')

  const notDir = await server.envScanTree!({ path: path.join(root, 'index.md') })
  assert.equal(notDir.ok, false)
  assert.equal(notDir.error.code, 'not_directory')

  // Boundary validation rejects unknown fields, NUL bytes, and invalid maxEntries.
  const unknownField = await (server.envScanTree as (raw: unknown) => Promise<{ ok: boolean; error?: { code: string } }>)({
    path: root,
    extra: true,
  })
  assert.equal(unknownField.ok, false)
  assert.equal(unknownField.error?.code, 'invalid')

  const nulPath = await server.envScanTree!({ path: `${root}\u0000bad` })
  assert.equal(nulPath.ok, false)
  assert.equal(nulPath.error.code, 'invalid')

  const badCap = await server.envScanTree!({ path: root, maxEntries: 0 })
  assert.equal(badCap.ok, false)
  assert.equal(badCap.error.code, 'invalid')
})
