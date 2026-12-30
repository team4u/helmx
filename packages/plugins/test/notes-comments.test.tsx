import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { createMemoryStorage, createReactDomHarness, ensureHappyDom, mustQuery, resetHappyDom } from '@helmx/test-kit/dom'
import { PluginClientContext, PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { PluginClientContext as Client } from '@helmx/protocol/browser'
import { UiStateProvider, UiStateStore } from '@helmx/ui'
import { useCommentDrafts } from '../src/notes/client/comment-drafts.ts'
import { useNoteComments } from '../src/notes/client/use-note-comments.ts'
import { NoteCommentTray } from '../src/notes/client/NoteCommentTray.tsx'
import type { NotesLibraryModel } from '../src/notes/client/useNotesLibraryModel.ts'
import { NotesWorkspaceStore } from '../src/notes/client/notes-workspace-store.ts'
import { resetNotesCacheForTests, seedNotesDocument } from '../src/notes/client/notes-cache.ts'
import { makeNoteTabKey } from '../src/notes/client/models.ts'
import type { sendNoteComments } from '../src/notes/client/comment-send.ts'

ensureHappyDom()
const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => { resetHappyDom(); resetNotesCacheForTests() })
const path = 'review.md'
const key = makeNoteTabKey('work', path)
const note = { vault: 'work', nodeId: 'local', bindingId: '1'.repeat(32), path, title: 'review', content: 'New plan', sha256: 'v1', modifiedAt: 1, size: 8,
  startLine: 1, endLine: 1, totalLines: 1, hasMore: false, target: key }
const noop = () => {}

function fixture(deliver: typeof sendNoteComments) {
  const notices: string[] = []
  const storage = createMemoryStorage()
  const createStore = () => new UiStateStore({ localStorage: storage, autoBindUnload: false })
  const ctx = createProxyMock<Client>({ locale: 'en', pluginId: 'builtin:notes', notify: (message: string) => notices.push(message) })
  const port = createProxyMock<PluginClientHostPort>({ getAuthenticated: () => true, subscribeAuthenticated: () => noop,
    subscribeConversationSummaryState: () => noop, useConversationPage: () => ({ pending: false, rows: [{ root: { id: 11, title: 'Review' } }] }) })
  let state: ReturnType<typeof useNoteComments>
  let saved = true
  let savedPath = path
  const store = { saveForComments: async () => saved ? { vaultId: 'work', note: { ...note, path: savedPath } } : undefined }
  function Reader({ source, content }: { source?: number; content: string }) {
    const drafts = useCommentDrafts('work', path, source)
    const readerRef = React.useRef<HTMLDivElement>(null)
    const model = createProxyMock<NotesLibraryModel>({ ...drafts, ctx, store, readerRef, hostTabActive: true, locale: 'en', activeVaultId: 'work',
      activeSession: { key, path, mountId: key, vaultId: 'work', note: { ...note, content } } })
    state = useNoteComments(model, deliver)
    return <><div ref={readerRef}><p className="notes-reader-prose-host">{content}</p></div><NoteCommentTray state={state} /></>
  }
  const initial = createStore()
  const render = (source?: number, content = note.content, ui = initial) => <UiStateProvider store={ui}>
    <PluginClientHostContext.Provider value={port}><PluginClientContext.Provider value={ctx}>
      <Reader source={source} content={content} />
    </PluginClientContext.Provider></PluginClientHostContext.Provider>
  </UiStateProvider>
  const select = async (host: HTMLElement, quote: string) => {
    const range = document.createRange()
    const node = mustQuery(host, 'p').firstChild!
    const start = node.textContent!.indexOf(quote)
    range.setStart(node, start)
    range.setEnd(node, start + quote.length)
    await dom.actRender(() => state.textActions.find(a => a.id === 'comment')!.onSelect(quote, range))
  }
  return { render, select, notices, createStore, state: () => state, failSave: () => { saved = false }, rename: () => { saved = true; savedPath = 'saved.md' } }
}

test('comments are scoped by source, restored from disk and blocked if stale, with independent destinations', async () => {
  const f = fixture(async () => { throw Error('Unexpected send') })
  await dom.withMountedRoot(f.render(7), async ({ host, rerender }) => {
    await f.select(host, 'New')
    await dom.actType(host.querySelector('textarea'), 'Please expand')
    await f.select(host, 'New')
    assert.equal(f.state().draft?.comments.length, 1)
    assert.equal(f.state().draft?.conversationId, 7)
    await dom.actClick(host.querySelector('[role="combobox"]'))
    await dom.actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('#11')))
    assert.equal(f.state().draft?.conversationId, 11)
    await rerender(f.render(8))
    assert.ok(!f.state().draft)
    await f.select(host, 'plan')
    assert.equal(f.state().draft?.conversationId, 8)
    await rerender(f.render(undefined))
    assert.ok(!f.state().draft)
    await rerender(f.render(7, 'A different plan', f.createStore()))
    assert.equal(f.state().draft?.conversationId, 11)
    assert.equal(f.state().draft?.comments[0]?.comment, 'Please expand')
    assert.ok(f.state().invalid)
    assert.ok(host.querySelector<HTMLButtonElement>('.notes-comment-bar > button:last-child')?.disabled)
  })
})

test('save first, preserve a newly created target through failed delivery, clear only after a positive receipt', async () => {
  const receipt = deferred<number>()
  const inputs: Parameters<typeof sendNoteComments>[1][] = []
  const f = fixture(async (_ctx, input) => {
    inputs.push(input)
    if (inputs.length === 1) { input.onCreated?.(72, '7b0aabdd-f376-48df-97ae-1c8426da07b2'); throw Error('Offline') }
    return receipt.promise
  })
  await dom.withMountedRoot(f.render(), async ({ host, rerender }) => {
    await f.select(host, 'New')
    await dom.actType(host.querySelector('textarea'), 'First')
    await f.select(host, 'plan')
    await dom.actType(host.querySelectorAll('textarea')[1], 'Second')
    await dom.actType(host.querySelectorAll('textarea')[2], 'Concise')
    const send = () => dom.actClick(host.querySelector('.notes-comment-bar > button:last-child'))
    f.failSave()
    await send()
    assert.equal(inputs.length, 0)
    f.rename()
    await send()
    assert.equal(inputs[0]?.note.path, 'saved.md')
    assert.equal(inputs[0]?.conversationId, undefined)
    assert.equal(inputs[0]?.summary, 'Concise')
    assert.deepEqual(inputs[0]?.comments.map(c => c.comment), ['First', 'Second'])
    assert.ok(host.textContent?.includes('Offline'))
    await rerender(f.render(undefined, note.content, f.createStore()))
    assert.equal(f.state().draft?.conversationId, 72)
    await send()
    assert.equal(inputs[1]?.conversationId, 72)
    assert.equal(inputs[1]?.requestId, '7b0aabdd-f376-48df-97ae-1c8426da07b2')
    assert.ok(f.state().draft?.sending)
    await send()
    assert.equal(inputs.length, 2)
    await dom.actRender(() => receipt.resolve(72))
    assert.ok(!f.state().draft)
    assert.ok(f.notices.includes('Comments sent to #72'))
    assert.ok(!host.querySelector('.notes-comment-bar'))
    await f.select(host, 'New')
    assert.equal(f.state().draft?.conversationId, 72)
  })
})

test('editing a stale window cannot overwrite a different conversation’s comments', async () => {
  const f = fixture(async () => 1)
  const a = f.createStore(), b = f.createStore()
  await dom.withMountedRoot(f.render(7, note.content, a), async ({ host, rerender }) => {
    await f.select(host, 'New')
    await dom.actType(host.querySelector('textarea'), 'First')
    await rerender(f.render(8, note.content, b))
    await f.select(host, 'plan')
    await dom.actType(host.querySelector('textarea'), 'Second')
    await rerender(f.render(7, note.content, a))
    await dom.actClick(host.querySelector('.notes-comment-bar button'))
    await dom.actType(host.querySelector('textarea'), 'Revised')
    await rerender(f.render(8, note.content, f.createStore()))
    assert.equal(f.state().draft?.comments[0]?.comment, 'Second')
  })
})

test('sensitive comment text stays in memory and removes the earlier saved copy', async () => {
  const f = fixture(async () => 1)
  await dom.withMountedRoot(f.render(7), async ({ host, rerender }) => {
    await f.select(host, 'New')
    await dom.actType(host.querySelector('textarea'), 'Check this setting')
    await dom.actType(host.querySelector('textarea'), ['password', 'example-value'].join('='))
    assert.ok(f.state().memoryOnly)
    assert.ok(f.state().draft?.comments[0]?.comment.includes('example-value'))
    await rerender(f.render(7, note.content, f.createStore()))
    assert.ok(!f.state().draft)
  })
})

test('allows 19 distinct selections, then explains the limit and keeps the draft', async () => {
  const f = fixture(async () => 1)
  const words = Array.from({ length: 20 }, (_, i) => `word-${String(i).padStart(2, '0')}`)
  await dom.withMountedRoot(f.render(9, words.join(' ')), async ({ host }) => {
    for (const word of words) await f.select(host, word)
    assert.equal(f.state().draft?.comments.length, 19)
    assert.match(f.notices.at(-1)!, /19/)
  })
})

test('saving for comments serializes the body and rename, returns the saved revision and rejects conflicts', async t => {
  const writes: string[] = []
  const moved: string[][] = []
  const ctx = createProxyMock<Client>({ callAction: async (id: string, input: Record<string, string>) => {
    if (id === 'index') return { notes: [] }
    if (id === 'read') return { ...note, path: 'final.md', title: 'final', content: 'saved body', sha256: 'v2' }
    writes.push(id)
    if (id === 'rename') return { path: 'final.md', title: 'final' }
    if (input.content === 'conflict') throw Object.assign(Error('409 conflict'), { status: 409, code: 'conflict' })
    return { ...note, content: input.content, sha256: 'v2' }
  } })
  seedNotesDocument(key, { note, editing: true })
  const store = new NotesWorkspaceStore(createProxyMock({ ctx, activeVaultId: 'work', selectedPath: path, hostTabActive: true,
    locale: 'en', autoSaveDelayMs: 60_000, persistedExpandedDirs: [], moveCommentDraft: (...args: string[]) => moved.push(args) }))
  t.onTestFinished(() => store.dispose())
  store.syncSelection()
  store.setDraftTitle(key, 'final')
  store.setDraftContent(key, 'saved body')
  const saved = await store.saveForComments(key)
  assert.deepEqual(writes, ['save', 'rename'])
  assert.deepEqual(moved, [[path, 'final.md']])
  assert.equal(saved?.note.path, 'final.md')
  assert.equal(saved?.note.sha256, 'v2')
  assert.equal(saved?.note.content, 'saved body')
  const current = store.getSnapshot().document!.key
  store.setDraftContent(current, 'conflict')
  assert.equal(await store.saveForComments(current), undefined)
  assert.equal(await store.saveForComments(current), undefined)
  assert.deepEqual(writes, ['save', 'rename', 'save'])
})
