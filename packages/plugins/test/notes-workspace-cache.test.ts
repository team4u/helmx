import assert from 'node:assert/strict'
import { test, vi, type TestContext } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import type { PluginClientContext as PluginContext } from '@helmx/protocol/browser'
import { ensureNotesVaults, ensureNotesVaultIndex, getCachedVaultIndex, resetNotesCacheForTests, seedNotesDocument } from '../src/notes/client/notes-cache.ts'
import { NotesWorkspaceStore } from '../src/notes/client/notes-workspace-store.ts'
import { makeNoteTabKey } from '../src/notes/client/models.ts'

test('shared index refreshes coalesce and late responses cannot replace newer previews or clear pending reads', async () => {
  const reads = Array.from({ length: 5 }, () => deferred<{ vault: string; vaultDir: string }>())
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
    const revoked = load(true)
    reads[4]!.reject({ code: 'resource_forbidden', status: 403 })
    assert.equal((await revoked).data, undefined)
    assert.equal(getCachedVaultIndex('work')?.data, undefined)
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

test('a vault catalog request belongs to one metadata revision across tabs', async () => {
  resetNotesCacheForTests()
  const old = deferred<unknown>()
  let calls = 0
  const ctx = createProxyMock<PluginContext>({ callAction: async () => ++calls === 1 ? old.promise : { vaults: calls === 2 ? [{ id: 'new' }] : [] } })
  const load = (metaRev: number) => ensureNotesVaults(ctx, { metaRev })
  try {
    const joined = Promise.all([load(1), load(1)])
    assert.equal(calls, 1)
    assert.equal((await load(2))?.[0]?.id, 'new')
    old.resolve({ vaults: [{ id: 'old' }] })
    await joined
    assert.equal((await load(2))?.[0]?.id, 'new')
    assert.equal(calls, 2)
    assert.deepEqual(await load(3), [])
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

function editingWorkspace(t: TestContext, action: (id: string, input: Record<string, unknown>) => Promise<unknown>) {
  resetNotesCacheForTests()
  vi.useFakeTimers()
  t.onTestFinished(() => { vi.useRealTimers() })
  const path = 'docs/one.md'
  const opened: string[] = []
  const ctx = createProxyMock<PluginContext>({
    notify: () => {}, openScreen: (target: string) => opened.push(target),
    callAction: (id: string, input: Record<string, unknown>) => id === 'index' ? Promise.resolve({ notes: [] }) : action(id, input),
  })
  const host = (selectedPath: string) => createProxyMock<ConstructorParameters<typeof NotesWorkspaceStore>[0]>({
    ctx, selectedPath, activeVaultId: 'work', folder: '', persistedExpandedDirs: [], locale: 'en', metaRev: 1,
    isSplit: false, readerRef: { current: null }, autoSaveDelayMs: 5, hostTabActive: true,
  })
  const store = new NotesWorkspaceStore(host(path))
  t.onTestFinished(() => { store.dispose(); resetNotesCacheForTests() })
  const key = makeNoteTabKey('work', path)
  const note = { path, title: 'one', vault: 'work', nodeId: 'local', bindingId: '1'.repeat(32), target: key, content: 'base', sha256: 'v1',
    totalLines: 1, startLine: 1, endLine: 1, hasMore: false, modifiedAt: 1, size: 4 }
  const select = (selectedPath: string) => {
    store.syncHost(host(selectedPath))
    if (selectedPath === path) seedNotesDocument(key, { note, editing: true })
    store.syncSelection()
  }
  select(path)
  return { store, key, note, select, opened, host, current: () => store.getSnapshot().document! }
}

test('closing after undo during a save writes the restored content against the acknowledged revision', async t => {
  const first = deferred<unknown>()
  const saves: unknown[] = []
  const { store, key, note } = editingWorkspace(t, async (id, input) => {
    assert.equal(id, 'save')
    assert.equal(input.expectedBindingId, note.bindingId)
    saves.push([input.content, input.expectedSha256])
    return saves.length === 1 ? first.promise : { ...note, content: input.content, sha256: 'v3' }
  })
  store.setDraftContent(key, 'intermediate')
  const saving = store.saveEdit(key)
  store.setDraftContent(key, note.content)
  const closing = store.handleBeforeHostTabClose()
  first.resolve({ ...note, content: 'intermediate', sha256: 'v2' })
  assert.equal(await closing, true)
  assert.deepEqual(saves, [['intermediate', 'v1'], ['base', 'v2']])
  await saving
})

test('a discarded reload cannot consume the autosave of text typed while it was pending', async t => {
  const read = deferred<unknown>()
  const saved: unknown[] = []
  const { store, key, note, current } = editingWorkspace(t, async (id, input) => {
    if (id === 'read') return read.promise
    saved.push([input.content, input.expectedSha256])
    return { ...note, content: input.content, sha256: 'v2' }
  })
  store.reloadNote(key)
  store.setDraftContent(key, 'typed during reload')
  await vi.advanceTimersByTimeAsync(10)
  assert.deepEqual(saved, [])
  read.resolve(note)
  await vi.advanceTimersByTimeAsync(10)
  assert.deepEqual(saved, [['typed during reload', 'v1']])
  assert.equal(current().note?.sha256, 'v2')
})

for (const action of ['rename', 'rename_folder']) {
  test(`${action} holds edits until the new path is known and preserves an independent title draft`, async t => {
    const move = deferred<unknown>()
    const saves: unknown[] = []
    const { store, key, note, current, select } = editingWorkspace(t, async (id, input) => {
      if (id === action) return move.promise
      if (id === 'read') return { ...note, path: input.path }
      saves.push([input.path, input.content])
      return { ...note, path: input.path, content: input.content, sha256: 'v2' }
    })
    const moving = action === 'rename' ? store.moveOrRenameNoteByPath(note.path, { title: 'two' }) : store.renameFolder('docs', 'new')
    store.setDraftContent(key, 'new content')
    if (action === 'rename_folder') store.setDraftTitle(key, 'local title')
    await vi.advanceTimersByTimeAsync(10)
    assert.deepEqual(saves, [])
    const path = action === 'rename' ? 'docs/two.md' : 'new/one.md'
    move.resolve(action === 'rename' ? { ...note, path, title: 'two' } : { path: 'new' })
    await moving
    assert.equal(current().mountId, key)
    // A cold host replacement consumes the same draft as an in-place tab rebind.
    select('')
    select(path)
    assert.equal(current().draftContent, 'new content')
    await vi.advanceTimersByTimeAsync(10)
    assert.deepEqual(saves, [[path, 'new content']])
    assert.equal(current().draftTitle, action === 'rename' ? 'two' : 'local title')
  })
}

test('a failed move releases the original writer and resumes autosave on the existing path', async t => {
  const move = deferred<unknown>()
  const saves: unknown[] = []
  const { store, key, note, opened } = editingWorkspace(t, async (id, input) => {
    if (id === 'rename') return move.promise
    saves.push([input.path, input.content])
    return { ...note, content: input.content, sha256: 'v2' }
  })
  const moving = store.moveOrRenameNoteByPath(note.path, { newFolder: 'archive' })
  store.setDraftContent(key, 'during move')
  await vi.advanceTimersByTimeAsync(10)
  assert.deepEqual(saves, [])
  move.reject(new Error('already exists'))
  await assert.rejects(moving, /already exists/)
  await vi.advanceTimersByTimeAsync(10)
  assert.deepEqual(saves, [[note.path, 'during move']])
  assert.deepEqual(opened, [])
})

test('a late folder rename cannot retarget a reopened editor with the same tab key', async t => {
  const move = deferred<unknown>()
  const { store, key, note, current, select, opened } = editingWorkspace(t, async () => move.promise)
  const moving = store.renameFolder('docs', 'new')
  select('')
  select(note.path)
  store.setDraftContent(key, 'fresh draft')
  move.resolve({ path: 'new' })
  await moving
  assert.equal(current().key, key)
  assert.equal(current().draftContent, 'fresh draft')
  assert.deepEqual(opened, [])
})

test('a delayed creation refreshes only the original vault and leaves the current navigation and refresh alone', async t => {
  resetNotesCacheForTests()
  const create = deferred<unknown>()
  const foreground = deferred<unknown>()
  const writes: unknown[] = []
  const indexes: unknown[] = []
  const ctx = createProxyMock<PluginContext>({
    openScreen: (target: string) => writes.push(target),
    callAction: async (id: string, input: Record<string, unknown>) => {
      if (id === 'create') return create.promise
      assert.equal(id, 'index')
      indexes.push(input.vault)
      return input.vault === 'work' ? { vaultDir: '/work' } : foreground.promise
    },
  })
  const host = (activeVaultId: string) => createProxyMock<ConstructorParameters<typeof NotesWorkspaceStore>[0]>({
    ctx, activeVaultId, selectedPath: '', isSplit: false, persistedExpandedDirs: [], locale: 'en', metaRev: 1,
    writeExpandedDirs: (dirs: unknown) => writes.push(dirs),
  })
  const store = new NotesWorkspaceStore(host('work'))
  t.onTestFinished(() => { store.dispose(); resetNotesCacheForTests() })
  const creating = store.createNote('docs')
  store.syncHost(host('other'))
  const refreshing = store.fetchIndex()
  create.resolve({ path: 'docs/created.md' })
  await creating
  assert.deepEqual(indexes, ['other', 'work'])
  await ensureNotesVaultIndex(ctx, 'work')
  assert.equal(getCachedVaultIndex('work')?.data?.vaultDir, '/work')
  assert.deepEqual(writes, [])
  assert.equal(store.getSnapshot().refreshing, true)
  foreground.resolve({ vaultDir: '/other' })
  await refreshing
  assert.equal(store.getSnapshot().refreshing, false)
})

test('a synchronous save listener joins the registered document write', async t => {
  const response = deferred<unknown>()
  const saved: unknown[] = []
  const { store, key, note, current } = editingWorkspace(t, async (id, input) => {
    assert.equal(id, 'save')
    saved.push(input.expectedSha256)
    return response.promise
  })
  store.setDraftContent(key, 'changed')
  let joined: Promise<void> | undefined
  const unsubscribe = store.subscribe(() => {
    if (!current().saving) return
    unsubscribe()
    joined = store.saveEdit(key)
  })
  const initial = store.saveEdit(key)
  response.resolve({ ...note, content: 'changed', sha256: 'v2' })
  await initial
  assert.ok(joined)
  await joined
  assert.deepEqual(saved, ['v1'])
})

for (const mode of ['reader', 'editing', 'started-during-rename']) {
  test(`rename hands off to an existing tab without losing either draft (${mode})`, async t => {
    const move = deferred<unknown>()
    const saves: unknown[] = []
    let renames = 0
    const { store, key, note, current, opened, host } = editingWorkspace(t, async (id, input) => {
      if (id === 'rename') { renames++; return move.promise }
      if (id === 'save') saves.push([input.path, input.content])
      return { ...note, title: 'two', path: input.path, content: input.content ?? note.content, sha256: id === 'save' ? 'v2' : 'v1' }
    })
    const path = 'docs/two.md'
    const target = new NotesWorkspaceStore(host(path))
    t.onTestFinished(() => target.dispose())
    target.markMounted()
    const targetKey = makeNoteTabKey('work', path)
    const moved = { ...note, path, title: 'two' }
    seedNotesDocument(targetKey, { note: { ...moved, content: 'stale' } })
    target.syncSelection()
    function editTarget() {
      target.startEdit(targetKey)
      target.setDraftContent(targetKey, 'independent')
    }
    if (mode === 'editing') editTarget()
    store.setDraftTitle(key, 'two')
    const renaming = store.commitTitleRename(key)
    store.setDraftContent(key, 'latest body')
    if (mode === 'started-during-rename') editTarget()
    move.resolve(moved)
    await renaming
    if (mode !== 'reader') {
      assert.equal(renames, mode === 'editing' ? 0 : 1)
      assert.deepEqual(opened, [])
      assert.equal(current().draftContent, 'latest body')
      assert.equal(target.getSnapshot().document?.draftContent, 'independent')
      return
    }
    assert.equal(opened.length, 1)
    store.dispose()
    target.syncSelection()
    const received = target.getSnapshot().document!
    assert.deepEqual([received.editing, received.draftContent, received.draftTitle], [true, 'latest body', 'two'])
    await vi.advanceTimersByTimeAsync(10)
    assert.deepEqual(saves, [[path, 'latest body']])
  })
}
