import assert from 'node:assert/strict'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, vi } from 'vitest'
import { NOTES_PLUGIN_ID } from '../src/notes/contracts.js'
import { attachNotesWatch, openNotesTestVault } from './helpers/notes-test-harness.js'
import { waitFor } from './helpers/plugin-test-env.js'

test('concurrent live index requests without a watch each return the default Vault', async t => {
  const h = await openNotesTestVault(t, { files: { 'alpha.md': '# Alpha', 'sub/beta.md': '# Beta' } })
  const index = () => h.invoke('index', { vault: 'default', live: true })
  const results = await Promise.all([index(), index()])
  for (const result of results) {
    assert.deepEqual(result.notes.map(note => note.path).sort(), ['alpha.md', 'sub/beta.md'])
  }
})

test('两个 Hub 的同名 Vault 和路径独立索引，关闭一个 Hub 后另一个仍能收到文件变化', async t => {
  const open = async (content: string) => {
    const hub = await openNotesTestVault(t, { files: { 'same.md': content } })
    const feed = await attachNotesWatch(hub, { vault: 'default' })
    t.onTestFinished(feed.close)
    await waitFor(() => feed.frames[0]?.type === 'ready')
    const hits = async (query: string) => (await hub.invoke('search', { query })).hits.map(hit => hit.path)
    return { hub, feed, hits }
  }
  const a = await open('alphaOnly'), b = await open('betaOnly')
  assert.notEqual(a.hub.dataDir, b.hub.dataDir)
  assert.deepEqual(await Promise.all([a.hits('alphaOnly'), b.hits('alphaOnly'), b.hits('betaOnly')]), [['same.md'], [], ['same.md']])
  await a.hub.close()
  assert.deepEqual([a.feed.closed(), b.feed.closed()], [true, false])
  await writeFile(path.join(b.hub.vaultDir, 'same.md'), 'betaChanged')
  await waitFor(() => b.feed.frames.some(f => f.type === 'changed' && f.paths.includes('same.md')))
  assert.deepEqual(await b.hits('betaChanged'), ['same.md'])
})

test('switching the default Vault during index rejects the old scan and isolates the new root', async t => {
  const h = await openNotesTestVault(t, { files: { 'old.md': '# Old' } })
  const next = path.join(h.dataDir, 'next')
  await h.seedFiles({ 'new.md': '# New' }, next)
  const index = () => h.invoke('index', { vault: 'default', live: true })
  await index()
  const fs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const scan = fs.scanTree.bind(fs)
  fs.scanTree = async (...args) => {
    const tree = await scan(...args)
    await h.kernel.plugins.setConfig(NOTES_PLUGIN_ID, { vaultDir: next })
    return tree
  }
  const spy = vi.spyOn(h.kernel.envFabric, 'scopedFs').mockReturnValueOnce(fs)
  t.onTestFinished(() => spy.mockRestore())
  await assert.rejects(index(), { code: 'vault_changed', status: 409 })
  const result = await index()
  assert.equal(result.vaultDir, next)
  assert.deepEqual(result.notes.map(note => note.path), ['new.md'])
})

test('visible Vault channels reconcile disk changes, including empty folders, atomic saves, deletes and reconnects', async t => {
  const h = await openNotesTestVault(t, { files: { 'alpha.md': '# Start' } })
  const scope = { vault: 'default' }
  await assert.rejects(attachNotesWatch(h, { ...scope, path: '/private' }), { code: 'validation_error' })
  const a = await attachNotesWatch(h, scope)
  t.onTestFinished(a.close)
  await waitFor(() => !!a.frames.length)
  assert.equal(a.frames[0]?.type, 'ready', JSON.stringify(a.frames))
  const b = await attachNotesWatch(h, scope)
  t.onTestFinished(b.close)
  await waitFor(() => !!b.frames.length)
  assert.deepEqual(b.frames[0], a.frames[0])
  const index = () => h.invoke('index', { live: true })
  assert.ok((await index()).notes.some(n => n.path === 'alpha.md'))
  a.close()
  await mkdir(path.join(h.vaultDir, 'empty'))
  await waitFor(() => b.frames.some(f => f.type === 'changed' && f.tree))
  assert.ok((await index()).tree.some(e => e.path === 'empty'))
  const disk = path.join(h.vaultDir, 'alpha.md')
  await writeFile(`${disk}.tmp`, '# Changed via external tool')
  await rename(`${disk}.tmp`, disk)
  await waitFor(() => b.frames.some(f => f.type === 'changed' && f.paths.includes('alpha.md')))
  assert.equal((await index()).notes.find(n => n.path === 'alpha.md')?.preview, '# Changed via external tool')
  assert.equal(a.frames.length, 1)
  b.frames.length = 0
  await rm(disk)
  await waitFor(() => b.frames.some(f => f.type === 'changed' && f.paths.includes('alpha.md')))
  assert.ok(!(await index()).notes.some(n => n.path === 'alpha.md'))
  b.close()
  await h.seedFiles({ 'new/recreated.md': '# New' })
  const c = await attachNotesWatch(h, scope)
  t.onTestFinished(c.close)
  await waitFor(() => c.frames[0]?.type === 'ready')
  assert.ok((await index()).notes.some(n => n.path === 'new/recreated.md'))
})

test('public watch shares the reconciled Vault feed without a ticket and releases individual waiters', async t => {
  const h = await openNotesTestVault(t, { files: { 'a.md': 'original' } })
  const feed = await attachNotesWatch(h, { vault: 'default' })
  t.onTestFinished(feed.close)
  await waitFor(() => feed.frames[0]?.type === 'ready')
  const abort = new AbortController()
  const pending = h.invoke('watch', { timeoutMs: 5000 }, { conversationId: 1 }, { surface: 'run_action' })
  const cancelled = h.invoke('watch', {}, { signal: abort.signal })
  assert.deepEqual(await h.invoke('watch', { timeoutMs: 10 }), {
    vault: 'default', nodeId: 'local', status: 'timeout', paths: [], tree: false, overflow: false,
  })
  abort.abort()
  await assert.rejects(cancelled, { code: 'aborted' })
  feed.close()
  await writeFile(path.join(h.vaultDir, 'a.md'), 'external change')
  assert.deepEqual(await pending, { vault: 'default', nodeId: 'local', status: 'changed', paths: ['a.md'], tree: true, overflow: false })
  await assert.rejects(h.invoke('watch', { vault: 'unmounted' }), { code: 'not_found' })
  await assert.rejects(h.invoke('watch', { timeoutMs: 0 }), { code: 'validation_error' })
})

test('standalone watch owns the listener until the last waiter leaves and rejects on unlink', async t => {
  const h = await openNotesTestVault(t)
  const external = path.join(h.dataDir, 'external')
  await mkdir(external)
  const vault = 'external'
  await h.invoke('add_vault', { path: external, id: vault })
  const fs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: external })
  const spy = vi.spyOn(h.kernel.envFabric, 'scopedFs').mockReturnValue(fs)
  t.onTestFinished(() => spy.mockRestore())
  const watch = vi.spyOn(fs, 'watch')
  const first = h.invoke('watch', { vault, timeoutMs: 5000 })
  await waitFor(() => watch.mock.calls.length === 1)
  await h.invoke('index', { vault, live: true })
  await h.invoke('create', { vault, title: 'Observed' })
  assert.deepEqual((await first).paths, ['Observed.md'])
  assert.ok(watch.mock.calls[0]?.[2]?.aborted)
  const second = assert.rejects(h.invoke('watch', { vault, timeoutMs: 5000 }), { code: 'vault_changed' })
  await waitFor(() => watch.mock.calls.length === 2)
  await h.invoke('remove_vault', { id: vault })
  await second
  assert.ok(watch.mock.calls[1]?.[2]?.aborted)
})

test('Notes subscriptions resolve only mounted vaults, isolate writes and stop on unlink', async t => {
  const h = await openNotesTestVault(t)
  const external = path.join(h.dataDir, 'external')
  await mkdir(external)
  await h.invoke('add_vault', { path: external, id: 'external' })
  const feed = await attachNotesWatch(h, { vault: 'external' })
  t.onTestFinished(feed.close)
  await waitFor(() => feed.frames[0]?.type === 'ready')
  await h.invoke('create', { vault: 'external', title: 'Internal', content: 'Shared content' })
  await waitFor(() => feed.frames.some(f => f.type === 'changed' && f.paths.includes('Internal.md')))
  await h.invoke('remove_vault', { id: 'external' })
  assert.equal(feed.closed(), true)
  await assert.rejects(attachNotesWatch(h, { vault: 'external' }), { code: 'not_found' })
})
