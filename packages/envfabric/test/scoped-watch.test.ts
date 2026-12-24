import assert from 'node:assert/strict'
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, vi } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { waitFor } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { createTestFabric } from './helpers/envfabric-fixtures.js'

test('scoped watches share the native handle, isolate subscriptions and cover atomic replacement', async t => {
  const rootPath = useTempDir(t, 'helmx-watch-')
  const open = vi.spyOn(NodeExecutionEnv.prototype, 'watch')
  t.onTestFinished(() => { open.mockRestore() })
  const fabric = createTestFabric(t)
  const fs = () => fabric.execution.scopedFs({ nodeId: 'local', rootPath })
  const target = { path: '', recursive: true, exclude: { hidden: true, names: ['vendor'] } }
  const a = new AbortController()
  const changes: string[] = []
  const [first, second] = await Promise.all([
    fs().watch(target, () => assert.fail('detached subscriber'), a.signal),
    fs().watch(target, e => { if (e.kind === 'paths') changes.push(...e.paths) }),
  ])
  assert.equal(open.mock.calls.length, 1)
  assert.equal(first.mode, second.mode)
  a.abort()
  await first.stop()
  await mkdir(path.join(rootPath, 'dir'))
  await mkdir(path.join(rootPath, 'vendor'))
  await writeFile(path.join(rootPath, 'vendor', 'ignore.md'), 'ignored')
  await writeFile(path.join(rootPath, '.tmp'), 'note')
  await rename(path.join(rootPath, '.tmp'), path.join(rootPath, 'dir', 'note.md'))
  await waitFor(() => changes.includes('dir/note.md'), { timeoutMs: 8000 })
  assert.ok(changes.every(p => !p.startsWith('vendor') && !p.startsWith('.') && !path.isAbsolute(p)))
  await Promise.all([second.stop(), second.stop()])
  const again = await fs().watch(target, () => {})
  assert.equal(open.mock.calls.length, 2)
  await fabric.dispose()
  await again.stop()
})

test('watch guards reject path escapes and stop after symlink retargeting', async t => {
  const parent = useTempDir(t, 'helmx-watch-root-')
  const rootPath = path.join(parent, 'vault')
  const folder = path.join(rootPath, 'folder')
  await mkdir(folder, { recursive: true })
  const fs = createTestFabric(t).execution.scopedFs({ nodeId: 'local', rootPath })
  for (const path of ['../secret', 'a/../b', '/secret', 'D:/root', '\\root']) {
    await assert.rejects(fs.watch({ path }, () => {}), { code: 'validation_error' })
  }
  const errors: string[] = []
  const watcher = await fs.watch({ path: 'folder', recursive: true }, e => {
    if (e.kind === 'failed') errors.push(e.error.code)
    if (e.kind === 'paths') assert.ok(e.paths.every(p => p === 'folder' || p.startsWith('folder/')))
  })
  await rename(folder, path.join(parent, 'moved'))
  await symlink(parent, folder, 'junction')
  await assert.rejects(fs.watch({ path: 'folder' }, () => {}), { code: 'path_escape' })
  await waitFor(() => errors.length === 1, { timeoutMs: 8000 })
  await watcher.stop()
})

test('environment cleanup releases one lease without interrupting other consumers', async t => {
  const cwd = useTempDir(t, 'helmx-watch-lease-')
  const fabric = createTestFabric(t)
  const a = fabric.execution.envFor('local', cwd)
  const b = fabric.execution.envFor('local', cwd)
  const hit: number[] = []
  const targets = [{ path: 'missing.txt' }]
  const left = await a.watch(targets, () => hit.push(1), BACKGROUND_CONTEXT)
  const right = await b.watch(targets, () => hit.push(2), BACKGROUND_CONTEXT)
  assert.ok(left.ok && right.ok)
  await a.cleanup(BACKGROUND_CONTEXT)
  await writeFile(path.join(cwd, 'missing.txt'), 'added')
  await waitFor(() => hit.includes(2), { timeoutMs: 8000 })
  assert.ok(!hit.includes(1))
  await right.value.stop(BACKGROUND_CONTEXT)
})
