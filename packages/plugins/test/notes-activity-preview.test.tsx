import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { createReactDomHarness, ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { createPluginClientContext, PluginClientContext } from '@helmx/plugin-client'
import type { PluginClientContext as PluginContext } from '@helmx/protocol/browser'
import { makeNoteTabKey, type NoteReadResult } from '../src/notes/client/models.ts'
import { ensureNotesVaults, ensureNotesVaultIndex, getCachedVaultIndex, resetNotesCacheForTests, seedNotesDocument } from '../src/notes/client/notes-cache.ts'
import { NotesWorkspaceStore } from '../src/notes/client/notes-workspace-store.ts'

ensureHappyDom()
const { NoteActivityPreview } = await import('../src/notes/client/NoteActivityPreview.tsx')
const dom = createReactDomHarness({ react: React, act: (fn) => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const path = 'Shared.md'
function previewContext(locale: PluginContext['locale'], call: PluginContext['callAction']) {
  return createPluginClientContext(createProxyMock({
    getLocale: () => locale, getTheme: () => 'light',
    invokePluginAction: (_plugin: string, id: string, input: unknown) => call(id, input),
  }), 'builtin:notes', undefined)
}

function openNote(ctx: PluginContext, vault: string, editing: boolean) {
  const store = new NotesWorkspaceStore(createProxyMock<ConstructorParameters<typeof NotesWorkspaceStore>[0]>({ ctx, activeVaultId: vault, selectedPath: path, persistedExpandedDirs: [] }))
  const note = createProxyMock<NoteReadResult>({ vault, path, content: `Saved ${vault}`, title: 'Shared' })
  store.markMounted()
  seedNotesDocument(makeNoteTabKey(vault, path), { note, editing })
  store.syncSelection()
  return store
}

test('task previews track live drafts including cleared text, scoped to the exact vault and path', async () => {
  const calls: string[] = []
  const ctx = previewContext('zh-CN', async id => { calls.push(id) })
  const personal = openNote(ctx, 'default', false)
  const work = openNote(ctx, 'work', true)
  const key = makeNoteTabKey('work', path)
  work.setEditorComposing(key, true)
  const render = (params: Record<string, string>) => <PluginClientContext.Provider value={ctx}><NoteActivityPreview surface="screen" params={params} /></PluginClientContext.Provider>
  try {
    await dom.withMountedRoot(render({}), async ({ container, rerender }) => {
      assert.equal(container.textContent, '')
      await rerender(render({ vault: 'work', path }))
      await React.act(() => work.setDraftContent(key, '**草稿** [链接](other.md)'))
      assert.equal(container.querySelector('strong')?.textContent, '草稿')
      assert.ok(container.querySelector('a, textarea, [contenteditable]') === null)
      await React.act(() => work.setDraftContent(key, ''))
      assert.equal(container.textContent, '正文为空')
      await rerender(render({ path }))
      assert.equal(container.textContent, 'Saved default')
      await rerender(render({ path, vault: 'work' }))
      assert.equal(container.textContent, '正文为空')
      assert.deepEqual(calls, [])
    })
  } finally {
    work.dispose()
    personal.dispose()
  }
})

test('cold task cards only read the requested note and ignore a late reply after switching paths', async () => {
  const first = deferred<NoteReadResult>()
  const calls: unknown[] = []
  const ctx = previewContext('en', async (id, input) => {
    calls.push([id, input])
    if (calls.length === 1) return first.promise
    if (calls.length === 2) return { vault: 'work', path, content: '' }
    return { vault: 'work', path: 'Read.md', content: '**Read only**' }
  })
  const render = (target: string) => <PluginClientContext.Provider value={ctx}><NoteActivityPreview surface="screen" params={{ vault: 'work', path: target }} /></PluginClientContext.Provider>
  await dom.withMountedRoot(render('Other.md'), async ({ container, rerender }) => {
    await rerender(render(path))
    await React.act(async () => { first.resolve(createProxyMock<NoteReadResult>({ vault: 'work', path: 'Other.md', content: 'Other' })) })
    assert.equal(container.textContent, 'Empty note')
    await rerender(render('Read.md'))
    assert.equal(container.querySelector('strong')?.textContent, 'Read only')
    assert.deepEqual(calls, ['Other.md', path, 'Read.md'].map((name) => ['read', { vault: 'work', path: name, live: true, limit: 14 }]))
  })
})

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
