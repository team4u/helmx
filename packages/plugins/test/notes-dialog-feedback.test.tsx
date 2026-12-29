import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { createReactDomHarness, ensureHappyDom, mustQuery, resetHappyDom } from '@helmx/test-kit/dom'
import { PluginClientContext, PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { ContextReference, PluginClientContext as PluginContext, UiNoticeLevel } from '@helmx/protocol/browser'
import { buildNoteTarget, NOTES_PLUGIN_ID } from '../src/notes/navigation.ts'
import type { NotesWorkspaceStore } from '../src/notes/client/notes-workspace-store.ts'
import type { NoteReadResult, NotesVaultInfo } from '../src/notes/client/models.ts'

ensureHappyDom()
const { NoteInternalLinkPreview } = await import('../src/notes/client/NoteInternalLinkPreview.tsx')
const { NoteReferencePreview } = await import('../src/notes/client/NoteReferencePreview.tsx')
const { VaultManagerDialog } = await import('../src/notes/client/VaultManagerDialog.tsx')
const { FolderNameDialog, MoveNoteDialog, RenameNoteDialog } = await import('../src/notes/client/NoteOrganizeDialogs.tsx')
const dom = createReactDomHarness({ react: React, act: (fn) => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const vault = (id: string, label: string): NotesVaultInfo => ({ id, label, path: `/${id}`, nodeId: 'local', isDefault: false, exists: true, online: true })
const noop = () => {}
const button = (host: ParentNode, text: string): HTMLButtonElement => {
  const match = [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === text)
  assert.ok(match, `Missing button ${text}`)
  return match
}

function createNotesDialogHost(overrides: Partial<PluginClientHostPort> = {}, contextOverrides: Partial<PluginContext> = {}) {
  const notices: Array<{ message: string; tone?: UiNoticeLevel }> = []
  const ctx = createProxyMock<PluginContext>({
    pluginId: NOTES_PLUGIN_ID, locale: 'en', theme: 'dark', conversationId: undefined,
    notify: (message: string, tone?: UiNoticeLevel) => notices.push({ message, tone }), ...contextOverrides,
  })
  const port = createProxyMock<PluginClientHostPort>({ subscribePrefs: () => noop, subscribeNodes: () => noop, ...overrides })
  return {
    notices,
    wrap: (child: React.ReactNode) => (
      <PluginClientHostContext.Provider value={port}>
        <PluginClientContext.Provider value={ctx}>{child}</PluginClientContext.Provider>
      </PluginClientHostContext.Provider>
    ),
  }
}

const reviewedSha = 'a'.repeat(64)
const currentSha = 'b'.repeat(64)
const markdown: PluginClientHostPort['markdown'] = { view: ({ text }) => <pre>{text}</pre>, codeBlock: () => null }
const referenceNote = (location: Pick<NoteReadResult, 'vault' | 'path' | 'startLine' | 'endLine'>, content: string): NoteReadResult => ({
  ...location, content, totalLines: 5, sha256: reviewedSha, hasMore: location.endLine < 5,
  nodeId: 'local', target: buildNoteTarget(location.path, location.vault), title: 'Review', modifiedAt: 0, size: content.length,
})

test('A whole note reference previews all saved Markdown and opens its original note', async () => {
  const note = referenceNote({ vault: 'default', path: 'inbox/Review.md', startLine: 1, endLine: 5 }, '# Start\n\nFirst paragraph\n\nLast paragraph')
  const events: unknown[] = []
  const host = createNotesDialogHost({ markdown }, {
    callAction: async (id, input) => { events.push([id, input]); return note },
    openScreen: (target, options) => { events.push([target, options]) },
  })
  await dom.withMountedRoot(host.wrap(<NoteReferencePreview
    reference={{ provider: NOTES_PLUGIN_ID, id: note.path, label: note.title }} onClose={navigate => { events.push('close'); navigate?.() }} />), async ({ container }) => {
    await dom.waitForCondition(() => container.querySelector('pre')?.textContent === note.content)
    assert.deepEqual(events, [['read_text', { path: note.path }]])
    assert.ok(container.querySelector('[role="dialog"]') === null)
    assert.ok(container.querySelector('[aria-label="Open in workbench"]') === null)
    await dom.actClick(button(container, 'Open note'))
    assert.deepEqual(events.slice(1), ['close', [note.target, { tabMode: 'pinned' }]])
  })
})

test('A section reference reads its exact range from the selected vault and offers both open actions', async () => {
  const note = referenceNote({ vault: 'work', path: 'docs/Project review.md', startLine: 2, endLine: 4 }, '## Decisions\n\nKeep this section')
  const reference: ContextReference = {
    provider: NOTES_PLUGIN_ID, id: `${note.vault}:${note.path}#L2-L4`, label: 'Decisions',
    target: buildNoteTarget(note.path, note.vault, 'L2-L4', reviewedSha),
  }
  const events: unknown[] = []
  const host = createNotesDialogHost({ markdown }, {
    callAction: async (id, input) => { events.push([id, input]); return note },
    openScreen: target => { events.push(target) },
  })
  await dom.withMountedRoot(host.wrap(<NoteReferencePreview reference={reference}
    onClose={navigate => { events.push('close'); navigate?.() }} onOpenInWorkbench={() => { events.push('close', 'workbench') }} />), async ({ container }) => {
    await dom.waitForCondition(() => container.querySelector('pre')?.textContent === note.content)
    assert.deepEqual(events, [['read_text', { vault: note.vault, path: note.path, offset: 2, limit: 3 }]])
    await dom.actClick(button(container, 'Open note'))
    await dom.actClick(button(container, 'Open in workbench'))
    assert.deepEqual(events.slice(1), ['close', reference.target, 'close', 'workbench'])
  })
})

test('A changed revision or a shortened file hides the section and leaves the original note available', async () => {
  const note = referenceNote({ vault: 'default', path: 'Review.md', startLine: 2, endLine: 4 }, '## Reviewed section')
  const updatedRead = deferred<NoteReadResult>()
  let nextRead = Promise.resolve(note)
  const opened: string[] = []
  const host = createNotesDialogHost({ markdown }, { callAction: () => nextRead, openScreen: target => opened.push(target) })
  const render = (revision?: string) => host.wrap(<NoteReferencePreview onClose={navigate => navigate?.()} reference={{
    provider: NOTES_PLUGIN_ID, id: 'Review.md#L2-L4', label: 'Review', target: buildNoteTarget(note.path, note.vault, 'L2-L4', revision),
  }} />)
  await dom.withMountedRoot(render(reviewedSha), async ({ container, rerender }) => {
    await dom.waitForCondition(() => container.querySelector('pre')?.textContent === note.content)
    await rerender(host.wrap(null))
    nextRead = updatedRead.promise
    await rerender(render(reviewedSha))
    assert.ok(container.querySelector('pre') === null)
    await React.act(async () => updatedRead.resolve({ ...note, sha256: currentSha, content: 'Different text after another edit' }))
    assert.match(container.textContent ?? '', /position is no longer available/)
    assert.ok(container.querySelector('pre') === null)
    await dom.actClick(button(container, 'Open note'))
    assert.deepEqual(opened, [note.target])

    nextRead = Promise.resolve({ ...note, content: 'Only the start remains', totalLines: 2, endLine: 2, hasMore: false })
    await rerender(render())
    await dom.waitForCondition(() => /position is no longer available/.test(container.textContent ?? ''))
    assert.ok(container.querySelector('pre') === null)
  })
})

test('A conflicting target cannot redirect the note reference read', async () => {
  const calls: string[] = []
  const host = createNotesDialogHost({ markdown }, { callAction: async id => calls.push(id) })
  await dom.withMountedRoot(host.wrap(<NoteReferencePreview onClose={noop} reference={{
    provider: NOTES_PLUGIN_ID, id: 'work:Review.md#L2', label: 'Review', target: buildNoteTarget('Review.md', 'personal', 'L2', reviewedSha),
  }} />), ({ container }) => {
    assert.match(container.textContent ?? '', /note reference is invalid/)
    assert.deepEqual(calls, [])
  })
})

test('Vault manage results stay with their window and concurrent vault actions keep their own feedback', async () => {
  const host = createNotesDialogHost()
  const work = vault('work', 'Work'), personal = vault('personal', 'Personal'), archive = vault('archive', 'Archive')
  const oldRename = deferred<NotesVaultInfo>(), newRename = deferred<NotesVaultInfo>()
  const oldUnlink = deferred(), newUnlink = deferred()
  const calls: string[][] = []
  const render = (mode: 'manage' | null, reopened = false) => host.wrap(
    <VaultManagerDialog
      mode={mode} locale="en" inline vaults={[work, personal, archive]} activeVaultId="work"
      onClose={noop} onSwitchMode={noop} onSelectVault={noop} onAddVault={async () => work}
      onRenameVault={(id, label) => { calls.push(['rename', id, label]); return (reopened ? newRename : oldRename).promise }}
      onRemoveVault={(id) => { calls.push(['unlink', id]); return (reopened ? newUnlink : oldUnlink).promise }}
    />,
  )
  await dom.withMountedRoot(render('manage'), async ({ container, rerender }) => {
    const startActions = async (draft: string) => {
      await dom.actClick(container.querySelectorAll('button[aria-label="Rename"]')[0])
      await dom.actType(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input'), draft)
      await dom.actClick(button(container, 'Save'))
      await dom.actClick(container.querySelectorAll('button[aria-label="Unlink"]')[1])
      await dom.actClick(button(mustQuery(container, '[role="alertdialog"]'), 'Unlink'))
    }
    await startActions('Old draft')
    await rerender(render(null))
    await rerender(render('manage', true))
    await startActions('New draft')
    assert.deepEqual(calls, [
      ['rename', 'work', 'Old draft'], ['unlink', 'archive'],
      ['rename', 'work', 'New draft'], ['unlink', 'archive'],
    ])

    await React.act(async () => {
      oldRename.resolve({ ...work, label: 'Old draft' })
      oldUnlink.resolve()
    })
    assert.deepEqual(host.notices, [
      { message: 'Renamed vault to "Old draft"', tone: 'success' },
      { message: 'Unlinked vault "Archive" (files on disk were kept intact)', tone: 'success' },
    ])
    assert.equal(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').value, 'New draft')
    assert.ok(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').disabled)
    assert.ok(mustQuery<HTMLButtonElement>(container, 'button[aria-label="Unlink"]').disabled)
    assert.doesNotMatch(container.textContent ?? '', /Renamed vault to|Unlinked vault/)

    await React.act(async () => {
      newRename.reject(new Error('rename denied'))
      newUnlink.reject(new Error('unlink denied'))
    })
    const alerts = [...container.querySelectorAll('[role="alert"]')].map((item) => item.textContent)
    assert.ok(alerts.includes('Rename failed for vault "Work": rename denied'))
    assert.ok(alerts.includes('Unlink failed for vault "Archive": unlink denied'))
    assert.equal(host.notices.length, 2)
    assert.equal(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').disabled, false)
    assert.equal(mustQuery<HTMLButtonElement>(container, 'button[aria-label="Unlink"]').disabled, false)
  })
})

test('A completed rename keeps the draft belonging to another vault', async () => {
  const host = createNotesDialogHost()
  const work = vault('work', 'Work'), personal = vault('personal', 'Personal')
  const rename = deferred<NotesVaultInfo>()
  await dom.withMountedRoot(host.wrap(
    <VaultManagerDialog
      mode="manage" locale="en" inline vaults={[work, personal]} activeVaultId="work"
      onClose={noop} onSwitchMode={noop} onSelectVault={noop} onAddVault={async () => work}
      onRenameVault={() => rename.promise} onRemoveVault={async () => {}}
    />,
  ), async ({ container }) => {
    const renameInput = () => mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input')
    await dom.actClick(container.querySelectorAll('button[aria-label="Rename"]')[0])
    assert.ok(button(container, 'Save').disabled)
    await dom.actType(renameInput(), 'New Work')
    await dom.actClick(button(container, 'Cancel'))
    await dom.actClick(button(container, 'Keep editing'))
    assert.equal(renameInput().value, 'New Work')
    await dom.actClick(button(container, 'Save'))
    assert.ok(button(container, 'Done').disabled)
    await dom.actClick(mustQuery(container, 'button[aria-label="Rename"]'))
    await dom.actType(renameInput(), 'Personal draft')
    await React.act(async () => { rename.resolve({ ...work, label: 'New Work' }) })
    assert.equal(renameInput().value, 'Personal draft')
    assert.match(container.querySelector('.callout-ok [role="status"]')?.textContent ?? '', /Renamed vault to "New Work"/)
    assert.deepEqual(host.notices, [])
  })
})

test('Note rename validates the title and locks the localized actions while saving', async () => {
  const rename = deferred()
  const calls: string[][] = []
  let closed = 0
  await dom.withMountedRoot(
    <RenameNoteDialog inline locale="zh-CN" target={{ path: 'work/Old.md', title: 'Old' }}
      onClose={() => { closed++ }} onRenameNote={(path, title) => { calls.push([path, title]); return rename.promise }} />,
    async ({ container }) => {
      const input = mustQuery<HTMLInputElement>(container, 'input')
      await dom.actType(input, '  ')
      assert.ok(button(container, '保存').disabled)
      assert.ok(!button(container, '取消').disabled)
      await dom.actType(input, 'bad/name')
      await dom.actClick(button(container, '保存'))
      assert.equal(input.getAttribute('aria-invalid'), 'true')
      assert.deepEqual(calls, [])
      await dom.actType(input, '  New  ')
      await dom.actClick(button(container, '保存'))
      assert.deepEqual(calls, [['work/Old.md', 'New']])
      assert.equal(button(container, '保存').getAttribute('aria-busy'), 'true')
      assert.ok(button(container, '取消').disabled)
      assert.equal(closed, 0)
      await React.act(async () => { rename.resolve() })
      assert.equal(closed, 1)
    },
  )
})

test('Creating a folder uses its parent path and only enables Create for a nonblank name', async () => {
  const created: string[] = []
  await dom.withMountedRoot(
    <FolderNameDialog inline locale="en" mode={{ kind: 'create', parentFolder: 'work' }} onClose={noop}
      onCreateFolder={async path => { created.push(path) }} onRenameFolder={async () => assert.fail('unexpected rename')} />,
    async ({ container }) => {
      assert.ok(button(container, 'Create').disabled)
      await dom.actType(mustQuery<HTMLInputElement>(container, 'input'), 'Review')
      await dom.actClick(button(container, 'Create'))
      assert.deepEqual(created, ['work/Review'])
    },
  )
})

test('Move shows the folder kept after a failed move and retries without creating it again', async () => {
  const firstMove = deferred()
  const created: string[] = []
  const moves: string[][] = []
  let closed = 0
  await dom.withMountedRoot(
    <MoveNoteDialog
      target={{ path: 'inbox/todo.md', title: 'Todo' }} folders={['inbox']} locale="en" inline
      onClose={() => { closed += 1 }}
      onCreateFolder={async (path) => { created.push(path); return { created: true, path, nodeId: 'local', vault: 'default' } }}
      onMoveNote={async (path, folder) => { moves.push([path, folder]); if (moves.length === 1) await firstMove.promise }}
    />,
    async ({ container }) => {
      await dom.actClick(button(container, 'New folder'))
      await dom.actType(mustQuery<HTMLInputElement>(container, 'input[placeholder="e.g. projects/alpha"]'), 'archive')
      await dom.actClick(button(container, 'Move'))
      assert.deepEqual(created, ['archive'])
      assert.doesNotMatch(container.textContent ?? '', /was kept/)
      await React.act(async () => { firstMove.reject(new Error('move denied')) })
      assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /move denied/)
      assert.match(container.querySelector('.callout-warn [role="status"]')?.textContent ?? '', /new folder "archive" was kept/)
      assert.equal(container.querySelector('[role="option"][aria-selected="true"]')?.textContent?.trim(), 'archive')
      assert.equal(closed, 0)
      await dom.actClick(button(container, 'Move'))
      assert.deepEqual(created, ['archive'])
      assert.deepEqual(moves, [['inbox/todo.md', 'archive'], ['inbox/todo.md', 'archive']])
      assert.equal(closed, 1)
    },
  )
})

test('touch link preview retains its reader, outline and link focus across fullscreen changes', async () => {
  const host = createNotesDialogHost({ markdown: { view: () => <h2 id="summary">Summary</h2>, codeBlock: () => null } })
  const link = document.createElement('a')
  const note = createProxyMock<NoteReadResult>({ title: 'Review', content: '## Summary' })
  const store = createProxyMock<NotesWorkspaceStore>({ getResolveImageForNote: () => async () => null })
  let returned: HTMLAnchorElement | undefined
  function Preview() {
    const [open, setOpen] = React.useState(true)
    const focusRef = React.useRef<HTMLDivElement>(null)
    return open && <NoteInternalLinkPreview store={store} focusRef={focusRef} onEnter={noop} onLeave={noop}
      request={{ link, mobile: true, target: { vaultId: 'default', relPath: 'Review.md', anchor: 'summary' }, note }}
      onClose={() => setOpen(false)} onReturnFocus={target => { returned = target }} />
  }
  await dom.withMountedRoot(host.wrap(<Preview />), async () => {
    const dialog = mustQuery(document, '.notes-link-preview-sheet')
    const reader = mustQuery<HTMLElement>(dialog, '[role="region"][aria-label="Review"]')
    reader.scrollTop = 120
    await dom.actClick(mustQuery(dialog, 'button[aria-label="Fullscreen"]'))
    await dom.actClick(mustQuery(dialog, 'button[aria-label="Document outline"]'))
    const heading = mustQuery(dialog, '[role="tree"] [data-heading-id="summary"]')
    await dom.actKey(heading, 'Escape')
    assert.ok(!heading.isConnected && reader.isConnected)
    await dom.actClick(mustQuery(dialog, 'button[aria-label="Exit fullscreen"]'))
    assert.ok(dialog.querySelector('[role="region"]') === reader)
    assert.equal(reader.scrollTop, 120)
    assert.ok(returned === undefined)
    await dom.actClick(mustQuery(dialog, 'button[aria-label="Close"]'))
    await dom.waitForCondition(() => returned === link)
    assert.ok(!dialog.isConnected)
  })
})
