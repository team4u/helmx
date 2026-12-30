import assert from 'node:assert/strict'
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, vi } from 'vitest'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { FileError, ok, type FileChange, type FileWatcher, type Result } from '@earendil-works/pi-durable/env'
import { deferred, waitFor } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import { createLocalExecutionEnv } from '../src/index.js'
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

test.for(['unscoped', 'same cwd', 'changed cwd'])('environment cleanup releases only its own watch leases (%s)', async (mode, t) => {
  const cwd = useTempDir(t, 'helmx-watch-lease-')
  const fabric = createTestFabric(t)
  const env = (cwd: string) => mode === 'unscoped'
    ? fabric.execution.envFor('local', cwd)
    : fabric.execution.envForTarget({ nodeId: 'local', cwd, conversationId: 42 })
  const a = env(mode === 'changed cwd' ? useTempDir(t, 'helmx-watch-other-') : cwd)
  const b = env(cwd)
  const hit: number[] = []
  const targets = [{ path: 'missing.txt' }]
  const left = await a.watch(targets, () => hit.push(1), BACKGROUND_CONTEXT)
  const right = await b.watch(targets, () => hit.push(2), BACKGROUND_CONTEXT)
  assert.ok(left.ok && right.ok)
  if (mode === 'changed cwd') a.cwd = cwd
  await a.cleanup(BACKGROUND_CONTEXT)
  await writeFile(path.join(cwd, 'missing.txt'), 'added')
  await waitFor(() => hit.includes(2), { timeoutMs: 8000 })
  assert.ok(!hit.includes(1))
  await right.value.stop(BACKGROUND_CONTEXT)
})

test('an aborted lease does not wait for a shared open; failure callbacks can resubscribe immediately', async t => {
  const cwd = useTempDir(t, 'helmx-watch-open-')
  const pending = deferred<Result<FileWatcher, FileError>>()
  const sinks: Array<(event: FileChange) => void> = []
  const fake = vi.spyOn(NodeExecutionEnv.prototype, 'watch').mockImplementation(async (_targets, receive) => {
    sinks.push(receive)
    return pending.promise
  })
  t.onTestFinished(() => { fake.mockRestore() })
  const fabric = createTestFabric(t)
  const env = fabric.execution.envFor('local', cwd)
  const subscribe = (fn: (event: FileChange) => void) => env.watch([{ path: '.' }], fn, BACKGROUND_CONTEXT)
  const controller = new AbortController()
  const cancelled = env.watch([{ path: '.' }], () => {}, withAbortSignal(controller.signal, BACKGROUND_CONTEXT))
  let replacement: ReturnType<typeof subscribe> | undefined
  const received: string[] = []
  const first = subscribe(event => {
    if (event.kind === 'failed') replacement = subscribe(e => received.push(e.kind))
  })
  const second = subscribe(() => {})
  controller.abort()
  const result = await cancelled
  assert.ok(!result.ok && result.error.code === 'aborted')
  pending.resolve(ok({ mode: 'native', stop: async () => {} }))
  assert.ok((await first).ok && (await second).ok)
  assert.equal(sinks.length, 1)
  sinks[0]!({ kind: 'failed', error: new FileError('unknown', 'test disconnect') })
  assert.ok((await replacement)?.ok)
  assert.equal(sinks.length, 2)
  sinks[1]!({ kind: 'overflow' })
  assert.deepEqual(received, ['overflow'])
})

test('polling mode reconciles renamed and recreated subtrees without requiring native notifications', async t => {
  const cwd = useTempDir(t, 'helmx-watch-poll-')
  const env = createLocalExecutionEnv({ cwd, watch: { mode: 'polling', pollIntervalMs: 25 } })
  const changes = new Set<string>()
  const old = path.join(cwd, 'before')
  const next = path.join(cwd, 'after')
  await mkdir(old)
  await writeFile(path.join(old, 'file.md'), 'before')
  const watch = await env.watch([{ path: '.', recursive: true }], event => {
    if (event.kind === 'paths') for (const p of event.paths) changes.add(p)
  }, BACKGROUND_CONTEXT)
  assert.ok(watch.ok)
  t.onTestFinished(() => watch.value.stop(BACKGROUND_CONTEXT))
  assert.equal(watch.value.mode, 'polling')
  await rename(old, next)
  await waitFor(() => changes.has(old) && changes.has(next))
  changes.clear()
  await rm(next, { recursive: true })
  await waitFor(() => changes.has(path.join(next, 'file.md')))
  changes.clear()
  await mkdir(next)
  await writeFile(path.join(next, 'file.md'), 'new')
  await waitFor(() => changes.has(path.join(next, 'file.md')))
})
