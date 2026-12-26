import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import type { PluginClientContext as PluginContext } from '@helmx/protocol/browser'
import { ensureNotesVaults, ensureNotesVaultIndex, getCachedVaultIndex, resetNotesCacheForTests } from '../src/notes/client/notes-cache.ts'
import { NotesWorkspaceStore } from '../src/notes/client/notes-workspace-store.ts'

ensureHappyDom()
afterEach(() => resetHappyDom())

test('shared index refreshes coalesce and late responses cannot replace newer previews or clear pending reads', async () => {
  const reads = Array.from({ length: 4 }, () => deferred<{ vault: string; vaultDir: string }>())
  let calls = 0
  const ctx = createProxyMock<PluginContext>({ callAction: () => reads[calls++]!.promise })
  const load = (force = false) => ensureNotesVaultIndex(ctx, 'work', { force })
  try {
    const first = load()
    const joined = load()
    const fresh = load(true)
    reads[1]!.resolve({ vault: 'work', vaultDir: '/new' })
    assert.equal((await fresh).data?.vaultDir, '/new')
    reads[0]!.resolve({ vault: 'work', vaultDir: '/old' })
    for (const result of await Promise.all([first, joined])) assert.equal(result.data?.vaultDir, '/new')
    assert.equal(getCachedVaultIndex('work')?.data?.vaultDir, '/new')

    const stale = load(true)
    resetNotesCacheForTests()
    const afterReset = load()
    reads[2]!.reject(new Error('node_offline'))
    assert.equal((await stale).nodeOffline, true)
    assert.equal(getCachedVaultIndex('work'), undefined)
    const secondJoin = load()
    assert.equal(calls, 4)
    reads[3]!.resolve({ vault: 'work', vaultDir: '/latest' })
    for (const result of await Promise.all([afterReset, secondJoin])) assert.equal(result.data?.vaultDir, '/latest')
  } finally {
    resetNotesCacheForTests()
  }
})

test('a new metadata revision refreshes the index as soon as the previous read resolves', async () => {
  resetNotesCacheForTests()
  const first = deferred<{ vaultDir: string }>()
  let calls = 0
  const ctx = createProxyMock<PluginContext>({ callAction: () => ++calls === 1 ? first.promise : Promise.resolve({ vaultDir: '/new' }) })
  try {
    const old = ensureNotesVaultIndex(ctx, 'work', { metaRev: 1 })
    first.resolve({ vaultDir: '/old' })
    await Promise.resolve()
    const fresh = await ensureNotesVaultIndex(ctx, 'work', { metaRev: 2 })
    await old
    assert.equal(fresh.data?.vaultDir, '/new')
    assert.equal(getCachedVaultIndex('work')?.metaRev, 2)
  } finally {
    resetNotesCacheForTests()
  }
})

test('a vault catalog request belongs to one source snapshot and metadata revision across tabs', async () => {
  resetNotesCacheForTests()
  const old = deferred<unknown>()
  let calls = 0
  const ctx = createProxyMock<PluginContext>({ callAction: async () => ++calls === 1 ? old.promise : { vaults: [{ id: 'new' }] } })
  const load = (metaRev: number) => ensureNotesVaults(ctx, { metaRev, sourcesKey: 'same' })
  try {
    const joined = Promise.all([load(1), load(1)])
    assert.equal(calls, 1)
    assert.equal((await load(2))?.[0]?.id, 'new')
    old.resolve({ vaults: [{ id: 'old' }] })
    await joined
    assert.equal((await load(2))?.[0]?.id, 'new')
    assert.equal(calls, 2)
  } finally {
    resetNotesCacheForTests()
  }
})

for (const action of ['rename_folder', 'delete_folder']) {
  test(`late ${action} must not navigate or expand the same folder in another vault`, async t => {
    const done = deferred<unknown>()
    const writes: unknown[] = []
    const ctx = createProxyMock<PluginContext>({
      notify: () => {},
      callAction: async (id: string, input: Record<string, unknown>) => {
        if (id === 'index') return { vault: 'work', notes: [] }
        assert.equal(id, action)
        assert.equal(input.vault, 'work')
        return done.promise
      },
    })
    const host = (activeVaultId: string) => createProxyMock<ConstructorParameters<typeof NotesWorkspaceStore>[0]>({
      ctx, activeVaultId, folder: 'docs/guide', persistedExpandedDirs: [], locale: 'en', metaRev: 1,
      updateParams: (patch: unknown) => writes.push(patch), writeExpandedDirs: (dirs: unknown) => writes.push(dirs),
    })
    const store = new NotesWorkspaceStore(host('work'))
    t.onTestFinished(() => { store.dispose(); resetNotesCacheForTests() })
    const pending = action === 'rename_folder' ? store.renameFolder('docs', 'archive') : store.deleteFolder('docs')
    store.syncHost(host('personal'))
    done.resolve({ path: 'archive', movedNotes: [], deletedNotes: [] })
    await pending
    assert.deepEqual(writes, [])
  })
}
