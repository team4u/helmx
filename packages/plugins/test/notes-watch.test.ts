import assert from 'node:assert/strict'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test, vi } from 'vitest'
import { type PluginChannelConnection } from '@helmx/protocol'
import { NOTES_PLUGIN_ID, NOTES_PROFILE_ID, type NotesIndexResult } from '../src/notes/contracts.js'
import { openNotesTestVault } from './helpers/notes-test-harness.js'
import { waitFor } from './helpers/plugin-test-env.js'

type Frame = { type: 'ready'; mode: string } | { type: 'changed'; paths: string[]; tree: boolean; overflow: boolean } | { type: 'failed'; code: string }

async function attach(h: Awaited<ReturnType<typeof openNotesTestVault>>, scope: unknown) {
  const host = h.kernel.plugins
  const { ticket } = await host.issueChannelTicket(NOTES_PLUGIN_ID, 'watch', scope, { authKind: 'user' })
  const grant = host.consumeChannelTicket(NOTES_PLUGIN_ID, 'watch', ticket)
  const frames: Frame[] = []
  const listeners = new Set<(code: number, reason: string) => void>()
  let closed = false
  const connection: PluginChannelConnection = {
    send(data) { frames.push(JSON.parse(String(data))) },
    onMessage: () => () => {}, bufferedAmount: () => 0,
    onClose(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      for (const f of listeners) f(code, reason)
    },
  }
  await grant.attach(connection)
  return { frames, close: () => connection.close(), closed: () => closed }
}

test('concurrent live index requests without a watch each return the default Vault', async t => {
  const h = await openNotesTestVault(t, { files: { 'alpha.md': '# Alpha', 'sub/beta.md': '# Beta' } })
  const index = () => h.invoke<NotesIndexResult>('index', { vault: 'default', live: true })
  const results = await Promise.all([index(), index()])
  for (const result of results) {
    assert.deepEqual(result.notes.map(note => note.path).sort(), ['alpha.md', 'sub/beta.md'])
  }
})

test('switching the default Vault during index rejects the old scan and isolates the new root', async t => {
  const h = await openNotesTestVault(t, { files: { 'old.md': '# Old' } })
  const next = path.join(h.dataDir, 'next')
  await h.seedFiles({ 'new.md': '# New' }, next)
  const index = () => h.invoke<NotesIndexResult>('index', { vault: 'default', live: true })
  await index()
  const profile = await h.kernel.profiles.get(NOTES_PROFILE_ID)
  assert.ok(profile)
  const fs = h.kernel.envFabric.scopedFs({ nodeId: 'local', rootPath: h.vaultDir })
  const scan = fs.scanTree.bind(fs)
  fs.scanTree = async (...args) => {
    const tree = await scan(...args)
    await h.kernel.profiles.save({ ...profile, cwd: next })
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
  await assert.rejects(attach(h, { ...scope, path: '/private' }), { code: 'validation_error' })
  const a = await attach(h, scope)
  t.onTestFinished(a.close)
  await waitFor(() => !!a.frames.length)
  assert.equal(a.frames[0]?.type, 'ready', JSON.stringify(a.frames))
  const b = await attach(h, scope)
  t.onTestFinished(b.close)
  await waitFor(() => !!b.frames.length)
  assert.deepEqual(b.frames[0], a.frames[0])
  const index = () => h.invoke<NotesIndexResult>('index', { live: true })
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
  const c = await attach(h, scope)
  t.onTestFinished(c.close)
  await waitFor(() => c.frames[0]?.type === 'ready')
  assert.ok((await index()).notes.some(n => n.path === 'new/recreated.md'))
})

test('Notes subscriptions resolve only mounted vaults, isolate writes and stop on unlink', async t => {
  const h = await openNotesTestVault(t)
  const external = path.join(h.dataDir, 'external')
  await mkdir(external)
  await h.invoke('add_vault', { path: external, id: 'external' })
  const feed = await attach(h, { vault: 'external' })
  t.onTestFinished(feed.close)
  await waitFor(() => feed.frames[0]?.type === 'ready')
  await h.invoke('create', { vault: 'external', title: 'Internal', content: 'Shared content' })
  await waitFor(() => feed.frames.some(f => f.type === 'changed' && f.paths.includes('Internal.md')))
  await h.invoke('remove_vault', { id: 'external' })
  assert.equal(feed.closed(), true)
  const missing = await attach(h, { vault: 'external' })
  assert.ok(missing.frames[0]?.type === 'failed' && missing.frames[0].code === 'not_found')
  assert.ok(missing.closed())
})
