import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createProxyMock, deferred } from '@helmx/test-kit'
import { createReactDomHarness, ensureHappyDom, mustQuery, resetHappyDom } from '@helmx/test-kit/dom'
import { PluginClientContext, PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { PluginClientContext as PluginContext, UiNoticeLevel } from '@helmx/protocol/browser'
import type { NotesVaultInfo } from '../src/notes/client/models.ts'

ensureHappyDom()
const { VaultManagerDialog } = await import('../src/notes/client/VaultManagerDialog.tsx')
const { MoveNoteDialog } = await import('../src/notes/client/NoteOrganizeDialogs.tsx')
const dom = createReactDomHarness({ react: React, act: (fn) => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const vault = (id: string, label: string): NotesVaultInfo => ({ id, label, path: `/${id}`, nodeId: 'local', isDefault: false, exists: true, online: true, autoCommit: false })
const noop = () => {}
const button = (host: ParentNode, text: string): HTMLButtonElement => {
  const match = [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent?.trim() === text)
  assert.ok(match, `Missing button ${text}`)
  return match
}

function createVaultDialogHost() {
  const notices: Array<{ message: string; tone?: UiNoticeLevel }> = []
  const ctx = createProxyMock<PluginContext>({ pluginId: 'builtin:notes', locale: 'en', notify: (message: string, tone?: UiNoticeLevel) => notices.push({ message, tone }) })
  const port = createProxyMock<PluginClientHostPort>({ subscribePrefs: () => noop, subscribeNodes: () => noop })
  return {
    notices,
    wrap: (child: React.ReactNode) => (
      <PluginClientHostContext.Provider value={port}>
        <PluginClientContext.Provider value={ctx}>{child}</PluginClientContext.Provider>
      </PluginClientHostContext.Provider>
    ),
  }
}

test('Vault manage results stay with their window and concurrent vault actions keep their own feedback', async () => {
  const host = createVaultDialogHost()
  const work = vault('work', 'Work'), personal = vault('personal', 'Personal'), archive = vault('archive', 'Archive')
  const oldRename = deferred<NotesVaultInfo>(), newRename = deferred<NotesVaultInfo>()
  const oldToggle = deferred<NotesVaultInfo>(), newToggle = deferred<NotesVaultInfo>()
  const oldUnlink = deferred(), newUnlink = deferred()
  const calls: string[][] = []
  const render = (mode: 'manage' | null, reopened = false) => host.wrap(
    <VaultManagerDialog
      mode={mode} locale="en" inline vaults={[work, personal, archive]} activeVaultId="work"
      onClose={noop} onSwitchMode={noop} onSelectVault={noop} onAddVault={async () => work}
      onRenameVault={(id, label) => { calls.push(['rename', id, label]); return (reopened ? newRename : oldRename).promise }}
      onToggleAutoCommit={(id, enabled) => { calls.push(['toggle', id, String(enabled)]); return (reopened ? newToggle : oldToggle).promise }}
      onRemoveVault={(id) => { calls.push(['unlink', id]); return (reopened ? newUnlink : oldUnlink).promise }}
    />,
  )
  await dom.withMountedRoot(render('manage'), async ({ container, rerender }) => {
    const startActions = async (draft: string) => {
      await dom.actClick(container.querySelectorAll('button[aria-label="Rename"]')[0])
      await dom.actType(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input'), draft)
      await dom.actClick(button(container, 'Save'))
      await dom.actClick(container.querySelectorAll('[role="switch"]')[0])
      await dom.actClick(container.querySelectorAll('button[aria-label="Unlink"]')[1])
      await dom.actClick(button(mustQuery(container, '[role="alertdialog"]'), 'Unlink'))
    }
    await startActions('Old draft')
    await rerender(render(null))
    await rerender(render('manage', true))
    await startActions('New draft')
    assert.deepEqual(calls, [
      ['rename', 'work', 'Old draft'], ['toggle', 'personal', 'true'], ['unlink', 'archive'],
      ['rename', 'work', 'New draft'], ['toggle', 'personal', 'true'], ['unlink', 'archive'],
    ])

    await React.act(async () => {
      oldRename.resolve({ ...work, label: 'Old draft' })
      oldToggle.reject(new Error('old toggle denied'))
      oldUnlink.resolve()
    })
    assert.deepEqual(host.notices, [
      { message: 'Renamed vault to "Old draft"', tone: 'success' },
      { message: 'Auto-commit failed for vault "Personal": old toggle denied', tone: 'error' },
      { message: 'Unlinked vault "Archive" (files on disk were kept intact)', tone: 'success' },
    ])
    assert.equal(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').value, 'New draft')
    assert.ok(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').disabled)
    assert.ok(mustQuery<HTMLButtonElement>(container, '[role="switch"]').disabled)
    assert.ok(mustQuery<HTMLButtonElement>(container, 'button[aria-label="Unlink"]').disabled)
    assert.doesNotMatch(container.textContent ?? '', /old toggle denied|Renamed vault to|Unlinked vault/)

    await React.act(async () => {
      newRename.reject(new Error('rename denied'))
      newToggle.resolve({ ...personal, autoCommit: true })
      newUnlink.reject(new Error('unlink denied'))
    })
    const alerts = [...container.querySelectorAll('[role="alert"]')].map((item) => item.textContent)
    assert.ok(alerts.includes('Rename failed for vault "Work": rename denied'))
    assert.ok(alerts.includes('Unlink failed for vault "Archive": unlink denied'))
    assert.match(container.querySelector('.callout-ok [role="status"]')?.textContent ?? '', /Enabled auto-commit for "Personal"/)
    assert.equal(host.notices.length, 3)
    assert.equal(mustQuery<HTMLInputElement>(container, '.notes-vault-rename-row input').disabled, false)
    assert.equal(mustQuery<HTMLButtonElement>(container, 'button[aria-label="Unlink"]').disabled, false)
  })
})

test('A completed rename keeps the draft belonging to another vault', async () => {
  const host = createVaultDialogHost()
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
    await dom.actType(renameInput(), 'New Work')
    await dom.actClick(button(container, 'Save'))
    await dom.actClick(mustQuery(container, 'button[aria-label="Rename"]'))
    await dom.actType(renameInput(), 'Personal draft')
    await React.act(async () => { rename.resolve({ ...work, label: 'New Work' }) })
    assert.equal(renameInput().value, 'Personal draft')
    assert.match(container.querySelector('.callout-ok [role="status"]')?.textContent ?? '', /Renamed vault to "New Work"/)
    assert.deepEqual(host.notices, [])
  })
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
