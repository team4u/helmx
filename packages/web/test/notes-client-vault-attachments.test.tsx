/**
 * `builtin:notes` client DOM tests — New Note flows, edit-mode attachment Undo/orphan cleanup, Multi-Vault UI, and Phase 2 Knowledge Hub.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act } from 'react'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  EMOJI_RE, MODIFIED_LINKED_MS, MODIFIED_OVERVIEW_MS, actClick, actType, activeSurface, buttonByText,
  clickAndSettle, clickMenuItemByText, clickTabMenuItem, createNotesMemoryActions, dispatchNotesCommand, findByText,
  findCardMain, findTabTrigger, flushAct, makeNoteFixture, makeNotesIndex, makePngResponse,
  makeStandbyCall, makeUploadResponse, makeVault, noteLineMeta, openDropdownMenu, queryTabMenuBtn,
  setWysiwygBody, settle, setupNotesTestSuite, uploadFileInput, waitForCondition, waitForProseMirror,
  withBlobUrlMock, withNotesHost, withNotesMounted,
  type NotesHarnessOptions, type SampleNoteFixture,
} from './helpers/notes-client-harness.js'

const makeAssetEntry = (path: string, referencedBy: string[]) => ({ path, name: path.split('/').at(-1)!, mime: 'image/png', inlineSafe: true, size: 10, modifiedAt: 1, existsOnDisk: true, referencedBy })
const openSwitcherAndPick = async (sidebar: ParentNode, label: string) => { await clickAndSettle(sidebar.querySelector('.notes-vault-switcher-trigger')); await clickAndSettle(findByText(document, '.popover-item', label)) }
const singleNoteIndex = (vaultDir: string, path: string, title: string, modifiedAt = Date.now(), size = 20) =>
  makeNotesIndex(vaultDir, [{ path, title, excerpt: 'Body.', tags: [], modifiedAt, size, folder: '' }], [])

function createVaultCrudHandler(
  vaultsList: Array<Record<string, unknown>>,
  opts: {
    newId: string
    defaultLabel: string
    onIndex: (vault: string) => unknown
    onRead?: (vault: string) => unknown
    onSave?: (vault: string, input: Record<string, unknown>) => unknown
    onExtra?: (actionId: string, input: Record<string, unknown>) => unknown
  },
) {
  const addedCalls: Array<Record<string, unknown>> = []
  const updatedCalls: Array<Record<string, unknown>> = []
  const removedCalls: Array<Record<string, unknown>> = []
  const onAction = (actionId: string, input: Record<string, unknown>): unknown => {
    const vault = String(input['vault'] ?? 'default')
    if (actionId === 'vaults') return { vaults: structuredClone(vaultsList) }
    if (actionId === 'index') return opts.onIndex(vault)
    if (actionId === 'read' && opts.onRead) return opts.onRead(vault)
    if (actionId === 'save' && opts.onSave) return opts.onSave(vault, input)
    if (actionId === 'add_vault') {
      addedCalls.push(structuredClone(input))
      const created = makeVault(opts.newId, String(input['label'] ?? opts.defaultLabel), String(input['path']), {
        nodeId: String(input['nodeId'] ?? 'local'), ...(input['autoCommit'] !== undefined ? { autoCommit: input['autoCommit'] === true } : {}),
      })
      vaultsList.push(created); return structuredClone(created)
    }
    if (actionId === 'update_vault') {
      updatedCalls.push(structuredClone(input))
      const target = vaultsList.find((v) => v['id'] === input['id'])!
      if (typeof input['label'] === 'string') target['label'] = input['label']
      if (typeof input['autoCommit'] === 'boolean') target['autoCommit'] = input['autoCommit']
      return structuredClone(target)
    }
    if (actionId === 'remove_vault') {
      removedCalls.push(structuredClone(input))
      const idx = vaultsList.findIndex((v) => v['id'] === input['id'])
      if (idx >= 0) vaultsList.splice(idx, 1)
      return { id: String(input['id']), removed: true }
    }
    return opts.onExtra ? opts.onExtra(actionId, input) : {}
  }
  return { onAction, addedCalls, updatedCalls, removedCalls }
}

describe('notes-client-vault-attachments', () => {
  setupNotesTestSuite()

  test('New Note entries: Topbar CTA (honors folder filter), empty Vault/Folder CTAs, and ?create=1 StrictMode-safe deep link', async () => {
    let seq = 0
    const createdPayloads: Array<Record<string, unknown>> = []
    const noteStore: Record<string, SampleNoteFixture> = {}
    const createNote = (input: Record<string, unknown>) => {
      seq += 1; createdPayloads.push(input)
      const dir = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
      const newPath = `${dir}/note-${seq}.md`
      const doc = makeNoteFixture(newPath, `note-${seq}`, '---\ntitle: ""\n---\n\n', { modifiedAt: MODIFIED_OVERVIEW_MS + seq * 1000, sha256: `sha-new-${seq}` })
      noteStore[newPath] = doc; return structuredClone(doc)
    }
    const emptyOpts = (strictMode = false): NotesHarnessOptions & { metaRev: number } => ({
      locale: 'en', hostedSidebar: true, strictMode, autoSaveDelayMs: 60_000, metaRev: 1,
      onAction: (id, input) => id === 'index' ? { vaultDir: '/tmp-vault/notes', notes: [], tree: [], tags: [] } : id === 'read' ? structuredClone(noteStore[String(input['path'] ?? '')]) : id === 'create' ? createNote(input) : {},
    })

    await withNotesMounted(emptyOpts(false), {}, async ({ stageHost, getParams }) => {
      const btns = [...stageHost.querySelectorAll('.empty-state button')]
      assert.ok(btns.some((b) => (b.textContent ?? '').includes('New Note')) && btns.some((b) => (b.textContent ?? '').includes('Assistant')))
      await clickAndSettle(btns.find((b) => (b.textContent ?? '').includes('New Note')))
      assert.ok(seq === 1 && getParams()['path'] === 'inbox/2026-12/note-1.md')
      assert.deepEqual(createdPayloads[0], { title: 'Untitled' })
    })

    const mem = createNotesMemoryActions({ notes: noteStore, onCreate: createNote })
    await withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, { folder: 'projects' }, async ({ stageHost, getParams }) => {
      await clickAndSettle(buttonByText(stageHost, 'New Note'))
      assert.ok(seq === 2 && getParams()['path'] === 'projects/note-2.md')
      assert.deepEqual(createdPayloads[1], { folder: 'projects', title: 'Untitled' })
    })

    await withNotesMounted(emptyOpts(true), { create: '1', folder: 'topics/notes' }, async ({ getParams }) => {
      await waitForCondition(() => seq === 3); await settle()
      assert.deepEqual(createdPayloads[2], { folder: 'topics/notes', title: 'Untitled' })
      assert.ok(getParams()['create'] === undefined && getParams()['path'] === 'topics/notes/note-3.md')
    })
  })

  test('Edit-mode attachment removal supports Undo across auto-save, cleans orphans only on Done (protecting shared & open-draft refs), reclaims removed session uploads, and cascade-deletes via ConfirmDialog precheck', async () => {
    const [noteAPath, noteBPath, noteCPath] = ['topics/guide-a.md', 'topics/draft-b.md', 'topics/note-c.md']
    const [soloAsset, sharedSavedAsset, sharedDraftAsset] = ['assets/2026-12/solo.png', 'assets/2026-12/shared-saved.png', 'assets/2026-12/shared-draft.png']
    const notesDb: Record<string, SampleNoteFixture> = {
      [noteAPath]: makeNoteFixture(noteAPath, 'Guide A', `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})\n\n![SharedDraft](../${sharedDraftAsset})`, { size: 160, sha256: 'sha-guide-a-1' }),
      [noteBPath]: makeNoteFixture(noteBPath, 'Draft B', '# Draft B\n\nInitial text.', { modifiedAt: MODIFIED_LINKED_MS, size: 64, sha256: 'sha-draft-b-1' }),
      [noteCPath]: makeNoteFixture(noteCPath, 'Note C', `# Note C\n\n![Solo](../${soloAsset})`, { modifiedAt: MODIFIED_LINKED_MS - 1000, size: 64, sha256: 'sha-note-c-1' }),
    }
    const customIndex = makeNotesIndex('/tmp-vault/notes', Object.values(notesDb).map((n) => ({ path: n.path, title: n.title, excerpt: 'Text', tags: [], modifiedAt: n.modifiedAt, size: n.size, folder: 'topics' })), [])
    const deletedAssetCalls: Array<{ path: string; force?: boolean }> = []
    const deleteNoteCalls: Array<Record<string, unknown>> = []
    const saveCalls: Array<Record<string, unknown>> = []
    let [uploadSeq, saveSeq] = [0, 1]
    let resolveListAssets!: (value: unknown) => void
    let listAssetsDeferred: Promise<unknown> | null = null

    await withBlobUrlMock('notes-lifecycle', async ({ revoked }) => {
      await withNotesHost({
        locale: 'en', isSplit: false, hostedSidebar: true, autoSaveDelayMs: 60, metaRev: 0,
        onAction: async (id, input) => {
          if (id === 'index') return structuredClone(customIndex)
          if (id === 'read') return structuredClone(notesDb[String(input['path'] ?? '')])
          if (id === 'save') {
            saveCalls.push(structuredClone(input))
            const [p, content, sha] = [String(input['path'] ?? ''), String(input['content'] ?? ''), `sha-${String(input['path'] ?? '')}-${++saveSeq}`]
            if (notesDb[p]) notesDb[p] = { ...notesDb[p], content, ...noteLineMeta(content), sha256: sha }
            return { path: p, content, sha256: sha, modifiedAt: Date.now(), size: content.length }
          }
          if (id === 'delete_asset') {
            const [assetPath, force] = [String(input['path'] ?? ''), input['force'] === true]
            deletedAssetCalls.push({ path: assetPath, ...(force ? { force } : {}) })
            if (!force && assetPath === sharedSavedAsset) throw new Error(`Asset '${assetPath}' is still referenced`)
            return { path: assetPath, deleted: true }
          }
          if (id === 'list_assets') {
            if (listAssetsDeferred) return listAssetsDeferred
            return { vaultDir: '/tmp-vault/notes', referenceScanComplete: true, assets: String(input['notePath'] ?? '') === noteCPath ? [makeAssetEntry(soloAsset, [noteCPath])] : [makeAssetEntry(soloAsset, [noteAPath]), makeAssetEntry(sharedSavedAsset, [noteAPath, 'topics/other-saved.md'])] }
          }
          if (id === 'delete') { deleteNoteCalls.push(structuredClone(input)); return { path: String(input['path'] ?? ''), deleted: true, deletedAssets: input['deleteOrphanAssets'] === true ? [soloAsset] : [], retainedAssets: [] } }
          return {}
        },
        onFetchRoute: async (routePath, init) => {
          if ((init?.method ?? 'GET') === 'GET' && routePath.startsWith('/assets?')) return makePngResponse('a.png')
          if (init?.method === 'POST' && routePath.startsWith('/assets?')) {
            uploadSeq += 1
            const name = new URL(routePath, 'http://localhost').searchParams.get('name') ?? `up-${uploadSeq}.png`
            return makeUploadResponse(`assets/2026-12/20261204-09000${uploadSeq}-${name}`, name, '../', uploadSeq)
          }
          return new Response('{}', { status: 404 })
        },
      }, { path: noteAPath }, async ({ host, pane, harness, openNote }) => {
        const countEditAttachments = () => activeSurface(pane()).querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length
        await settle()
        await openNote()
        await clickAndSettle(findCardMain(pane(), 'Draft B'))
        await actClick(buttonByText(pane(), 'Edit')); await waitForProseMirror(activeSurface(pane()))
        await setWysiwygBody(activeSurface(pane()), `# Draft B\n\n![InDraft](../${sharedDraftAsset})`)

        await actClick(findTabTrigger(host, 'Guide A'))
        await actClick(buttonByText(pane(), 'Edit')); await waitForProseMirror(activeSurface(pane()))
        assert.equal(countEditAttachments(), 3)

        await uploadFileInput(activeSurface(pane()), 'temp-up.png')
        assert.equal(countEditAttachments(), 4)

        await actClick(activeSurface(pane()).querySelector('button[aria-label="Remove attachment solo.png"]'))
        assert.equal(countEditAttachments(), 3)
        await waitForCondition(() => saveCalls.some((c) => c['path'] === noteAPath))
        assert.equal(deletedAssetCalls.length, 0)

        await actClick(activeSurface(pane()).querySelector('button[aria-label="Undo"]'))
        assert.equal(countEditAttachments(), 4)

        await actClick(activeSurface(pane()).querySelector('button[aria-label*="temp-up.png"]'))
        await actClick(buttonByText(pane(), 'Done'))
        await waitForCondition(() => activeSurface(pane()).querySelector('h1.notes-doc-title') !== null && deletedAssetCalls.length === 1); await settle()
        assert.deepEqual(deletedAssetCalls, [{ path: 'assets/2026-12/20261204-090001-temp-up.png' }])
        deletedAssetCalls.length = 0; revoked.length = 0

        await actClick(buttonByText(pane(), 'Edit')); await waitForProseMirror(activeSurface(pane()))
        for (const name of ['solo.png', 'shared-saved.png', 'shared-draft.png']) await actClick(activeSurface(pane()).querySelector(`button[aria-label="Remove attachment ${name}"]`))
        assert.ok(activeSurface(pane()).querySelector('.notes-wysiwyg-attachments') === null)
        await actClick(buttonByText(pane(), 'Done'))
        await waitForCondition(() => activeSurface(pane()).querySelector('h1.notes-doc-title') !== null); await settle()

        const noteASaves = saveCalls.filter((c) => c['path'] === noteAPath)
        assert.ok(noteASaves.length >= 1 && noteASaves.every((c) => !('pruneRemovedAssets' in c)))
        assert.deepEqual(deletedAssetCalls.map((c) => c.path), [soloAsset, sharedSavedAsset])
        assert.ok(deletedAssetCalls.every((c) => c.force === undefined) && revoked.length >= 1 && harness.logs.notices.some((n) => n.message.includes('removed 1 unused attachment')))

        const updated = `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})`
        notesDb[noteAPath] = { ...notesDb[noteAPath]!, content: updated, ...noteLineMeta(updated) }
        await clickTabMenuItem(pane(), 'Reload from disk'); await settle()

        listAssetsDeferred = new Promise((r) => { resolveListAssets = r })
        await clickTabMenuItem(pane(), 'Delete'); await flushAct(1)
        assert.ok((pane().textContent ?? '').includes('Checking attachment references') && pane().querySelector<HTMLButtonElement>('button.btn-danger')!.disabled)

        resolveListAssets({ vaultDir: '/tmp-vault/notes', referenceScanComplete: true, assets: [makeAssetEntry(soloAsset, [noteAPath]), makeAssetEntry(sharedSavedAsset, [noteAPath, 'topics/other-saved.md'])] })
        listAssetsDeferred = null; await settle()

        const txt = pane().textContent ?? ''
        assert.ok(txt.includes('Also delete 1 orphan attachment(s) referenced only by this note') && txt.includes('solo.png') && txt.includes('1 other attachment(s) are still referenced elsewhere'))
        const checkbox = pane().querySelector<HTMLButtonElement>('button[role="checkbox"]')!
        assert.equal(checkbox.getAttribute('aria-checked'), 'true')
        await actClick(checkbox); assert.equal(checkbox.getAttribute('aria-checked'), 'false')
        await actClick(checkbox); assert.equal(checkbox.getAttribute('aria-checked'), 'true')

        const confirmBtn = pane().querySelector<HTMLButtonElement>('button.btn-danger')!
        assert.equal(confirmBtn.disabled, false)
        await clickAndSettle(confirmBtn)
        assert.deepEqual(deleteNoteCalls, [{ path: noteAPath, deleteOrphanAssets: true, excludeAssets: [sharedDraftAsset] }])

        await openNote()
        await clickAndSettle(findCardMain(pane(), 'Note C'))
        await clickTabMenuItem(pane(), 'Delete'); await settle()
        const optOut = pane().querySelector<HTMLButtonElement>('button[role="checkbox"]')!
        await actClick(optOut); assert.equal(optOut.getAttribute('aria-checked'), 'false')
        await clickAndSettle(pane().querySelector('button.btn-danger'))
        assert.deepEqual(deleteNoteCalls[1], { path: noteCPath })
      })
    })
  })

  test('Multi-Vault UI: Vault Switcher, persisted active vault & ?vault= sync, dirty flush before switch, README.md session isolation, Link Folder & Manage Vaults drawers, and external Ask AI reference', async () => {
    const vaultsList = [makeVault('default', 'Default Vault', '/vaults/default'), makeVault('work', 'Work Docs', '/vaults/work')]
    const defaultReadme = makeNoteFixture('README.md', 'Default Readme', '---\ntitle: "Default Readme"\n---\n\nDefault body.', { size: 64, sha256: 'sha-default-readme' })
    const workReadme = makeNoteFixture('README.md', 'Work Readme', '---\ntitle: "Work Readme"\n---\n\nWork body.', { modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: 60, sha256: 'sha-work-readme' })
    const savedCalls: Array<Record<string, unknown>> = []
    const crud = createVaultCrudHandler(vaultsList, {
      newId: 'personal', defaultLabel: 'Personal',
      onIndex: (v) => v === 'personal' ? { vaultDir: '/vaults/personal', notes: [], tree: [], tags: [] } : singleNoteIndex(v === 'work' ? '/vaults/work' : '/vaults/default', 'README.md', (v === 'work' ? workReadme : defaultReadme).title, (v === 'work' ? workReadme : defaultReadme).modifiedAt, (v === 'work' ? workReadme : defaultReadme).size),
      onRead: (v) => structuredClone(v === 'work' ? workReadme : defaultReadme),
      onSave: (v, input) => {
        savedCalls.push(structuredClone(input))
        const target = v === 'work' ? workReadme : defaultReadme
        target.content = String(input['content'] ?? ''); target.sha256 = v === 'work' ? 'sha-work-readme-2' : 'sha-default-readme-2'
        return { path: 'README.md', content: target.content, sha256: target.sha256, modifiedAt: Date.now(), size: target.content.length }
      },
    })

    setBuiltinClientStub({ docs: { meta: { rev: 0 }, sources: { vaults: [vaultsList[1]] } }, conversations: [] })
    await withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, onAction: crud.onAction }, { path: 'README.md' }, async ({ stageHost, sidebarSlot, getParams, harness }) => {
      assert.ok(sidebarSlot !== null && (stageHost.textContent ?? '').includes('Default body.') && !EMOJI_RE.test(sidebarSlot.textContent ?? ''))
      await actClick(buttonByText(stageHost, 'Edit')); await waitForProseMirror(stageHost)
      await setWysiwygBody(stageHost, 'Updated default body before switching vault.')

      await openSwitcherAndPick(sidebarSlot, 'Work Docs')
      assert.ok(savedCalls.length === 1 && savedCalls[0]!['vault'] === undefined && getParams()['vault'] === 'work')
      await clickAndSettle(findCardMain(stageHost, 'Work Readme'))
      assert.ok((stageHost.textContent ?? '').includes('Work body.'))

      const tabMenuBtn = queryTabMenuBtn(stageHost)
      await openDropdownMenu(tabMenuBtn); await clickMenuItemByText(document.body, 'Ask AI')
      await waitForCondition(() => document.activeElement === tabMenuBtn)
      assert.deepEqual(harness.logs.standbyCalls[0], makeStandbyCall('work:README.md', 'Work Readme', 'Work Docs · README.md', 'screen:builtin:notes/library?vault=work&path=README.md'))

      await openSwitcherAndPick(sidebarSlot, 'Link folder')
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="/path/to/your/notes"]')!, '/vaults/personal')
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="Defaults to folder name"]')!, 'Personal KB')
      await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
      assert.deepEqual(crud.addedCalls, [{ path: '/vaults/personal', label: 'Personal KB' }])
      assert.equal(getParams()['vault'], 'personal')

      await openSwitcherAndPick(sidebarSlot, 'Manage vaults')
      const renameBtns = [...stageHost.querySelectorAll<HTMLButtonElement>('button[aria-label="Rename"]')]
      assert.equal(renameBtns.length, 2)
      await actClick(renameBtns[1])
      await actType(stageHost.querySelector<HTMLInputElement>('input[aria-label="Vault display name"]')!, 'My KB')
      await clickAndSettle(buttonByText(stageHost, 'Save'))
      assert.deepEqual(crud.updatedCalls, [{ id: 'personal', label: 'My KB' }])

      await clickAndSettle(stageHost.querySelectorAll<HTMLButtonElement>('button[aria-label="Unlink"]')[1])
      assert.ok((stageHost.textContent ?? '').includes('NOT be deleted'))
      await clickAndSettle(buttonByText(stageHost, 'Unlink'))
      assert.deepEqual(crud.removedCalls, [{ id: 'personal' }])
      assert.equal(getParams()['vault'], undefined)
    })
  })

  test('Phase 2 Knowledge Hub UI wiring: client.tsx exports, standard conversation:<id> link navigation, Outline popover, Backlinks, History CAS restore, and double-click never enters edit', async () => {
    const clientMod = await importBuiltinClientModule('builtin:notes', 'client.tsx')
    assert.ok(typeof clientMod['NotesLibraryScreen'] === 'function' && typeof clientMod['ComposerCaptureMenuItem'] === 'function')
    const noteContent = '## Overview\n\nCore architecture paragraph for reading and editing.\n\n## Details\n\nDetailed design notes.\n\n> 来源：[对话 #42](conversation:42)'
    const saveCalls: Array<Record<string, unknown>> = []
    const hubIndex = makeNotesIndex('/vaults/default', [
      { path: 'topics/overview.md', title: 'Architecture Spec', excerpt: 'Core architecture paragraph.', modifiedAt: 1_710_000_000_000, size: noteContent.length, folder: 'topics' },
      { path: 'topics/linked.md', title: 'Linked Reference', excerpt: 'Mentions Architecture Spec.', modifiedAt: 1_709_000_000_000, size: 64, folder: 'topics' },
    ])

    await withNotesMounted({
      onAction: (id, input) => {
        if (id === 'vaults') return { vaults: [makeVault('default', 'Default Vault', '/vaults/default')] }
        if (id === 'index') return structuredClone(hubIndex)
        if (id === 'read' && input['path'] === 'topics/overview.md') return { ...makeNoteFixture('topics/overview.md', 'Architecture Spec', noteContent, { modifiedAt: 1_710_000_000_000, sha256: 'sha-current-v2' }), backlinks: [{ vault: 'default', path: 'topics/linked.md', title: 'Linked Reference', line: 5, excerpt: 'Mentions Architecture Spec.' }] }
        if (id === 'history') return { gitAvailable: true, canInitGit: false, autoCommit: true, isOwnRepo: true, entries: [{ rev: 'aaaaaaa111111111111111111111111111111111', shortRev: 'aaaaaaa', date: '2026-12-04T10:00:00Z', timestamp: 1_710_000_000_000, author: 'Tester', subject: 'Initial architecture spec' }] }
        if (id === 'revision') return { rev: String(input['rev'] ?? ''), path: String(input['path'] ?? ''), content: 'Old historical version.\n' }
        if (id === 'save') { saveCalls.push(structuredClone(input)); const c = String(input['content'] ?? ''); return { path: String(input['path'] ?? ''), content: c, sha256: 'sha-restored-v3', modifiedAt: Date.now(), size: c.length } }
        return {}
      },
    }, { path: 'topics/overview.md' }, async ({ stageHost, harness }) => {
      await settle()
      await actClick([...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === 'conversation:42'))
      assert.equal(harness.logs.splitScreens.at(-1), 'conversation:42')
      assert.ok(stageHost.querySelector('.notes-doc-header-controls') === null && stageHost.querySelector('.notes-reader-body [data-notes-outline-trigger="true"]') === null)
      assert.equal(stageHost.querySelector('.screen-header [data-notes-outline-trigger="true"]')?.textContent, 'Outline')

      const backlinks = stageHost.querySelector('.notes-backlinks-section')!
      assert.ok((backlinks.textContent ?? '').includes('Mentioned by (1)') && (backlinks.textContent ?? '').includes('Linked Reference'))

      await clickTabMenuItem(stageHost, 'Version History'); await settle()
      assert.ok((stageHost.textContent ?? '').includes('Initial architecture spec'))
      await clickAndSettle(buttonByText(stageHost, 'Restore this version'))
      await clickAndSettle(buttonByText(stageHost, 'Restore version'))
      assert.ok(saveCalls.length === 1 && saveCalls[0]!['expectedSha256'] === 'sha-current-v2')

      const closeBtn = stageHost.querySelector('button[aria-label="Close"]')
      if (closeBtn) await actClick(closeBtn)
      const prosePara = Object.assign(document.createElement('p'), { textContent: 'Core architecture paragraph for reading and editing.' })
      stageHost.querySelector('.notes-markdown-body')!.appendChild(prosePara)
      for (const pointerType of ['touch', 'pen', 'mouse'] as const) {
        const evt = Object.defineProperty(new Event('pointerdown', { bubbles: true }), 'pointerType', { value: pointerType })
        await act(async () => { prosePara.dispatchEvent(evt); prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) }); await settle()
        assert.ok(stageHost.querySelector('.notes-editor-wrap') === null)
      }
      assert.ok(stageHost.querySelector('.notes-markdown-body') !== null)
    })
  })

  test('Remote-node Vault UI: node Select picker, <nodeId> · <path> prefix + Offline badge, and clean offline EmptyState', async () => {
    const vaultsList = [makeVault('default', 'My Notes', '/vaults/default'), makeVault('remote-kb', 'Remote KB', '/srv/kb', { nodeId: 'gpu-box' }), makeVault('offline-kb', 'Offline KB', '/Users/dev/kb', { nodeId: 'mac-mini', exists: false, online: false })]
    const crud = createVaultCrudHandler(vaultsList, {
      newId: 'remote-docs', defaultLabel: 'Remote Docs',
      onIndex: (v) => {
        if (v === 'offline-kb') throw Object.assign(new Error("Node 'mac-mini' is offline"), { code: 'node_offline', status: 409 })
        return singleNoteIndex(v === 'remote-kb' ? '/srv/kb' : '/vaults/default', 'README.md', v === 'remote-kb' ? 'Remote Readme' : 'Local Readme')
      },
    })
    setBuiltinClientStub({
      docs: { meta: { rev: 0 }, sources: { vaults: vaultsList.slice(1) } }, conversations: [],
      hostNodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu-box.lan' }, { id: 'mac-mini', kind: 'byom', online: false, hostname: 'mac-mini.lan' }],
    })

    await withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, onAction: crud.onAction }, {}, async ({ stageHost, sidebarSlot }) => {
      await clickAndSettle(sidebarSlot!.querySelector('.notes-vault-switcher-trigger'))
      const pop = document.body.textContent ?? ''
      assert.ok(pop.includes('gpu-box · /srv/kb') && pop.includes('mac-mini · /Users/dev/kb') && pop.includes('Offline'))
      await clickAndSettle(findByText(document, '.popover-item', 'Offline KB'))
      const off = stageHost.textContent ?? ''
      assert.ok(off.includes('Remote node is offline') && off.includes('mac-mini') && !EMOJI_RE.test(off))

      await openSwitcherAndPick(sidebarSlot!, 'Link folder')
      assert.equal(stageHost.querySelectorAll('select').length, 0)
      await clickAndSettle(stageHost.querySelector('[role="combobox"], button.ui-select-trigger, [data-select-trigger]'))
      await clickAndSettle(findByText(document, '[role="option"]', 'gpu-box'))
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="/path/to/your/notes"]')!, '/srv/remote-docs')
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="Defaults to folder name"]')!, 'Remote Docs')
      await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
      assert.deepEqual(crud.addedCalls, [{ nodeId: 'gpu-box', path: '/srv/remote-docs', label: 'Remote Docs' }])
    })
  })

  test('Outline stays isolated to the active visible tab across <Activity> multi-tab switches', async () => {
    const noteA = makeNoteFixture('topics/alpha.md', 'Alpha Doc', '---\ntitle: "Alpha Doc"\n---\n\n## Shared Section\n\nAlpha part 1.\n\n## Alpha Deep\n\nAlpha part 2.', { size: 120, sha256: 'sha-alpha' })
    const noteB = makeNoteFixture('topics/beta.md', 'Beta Doc', '---\ntitle: "Beta Doc"\n---\n\n## Shared Section\n\nBeta part 1.\n\n## Beta Deep\n\nBeta part 2.', { modifiedAt: MODIFIED_LINKED_MS, size: 120, sha256: 'sha-beta' })
    const multiIndex = makeNotesIndex('/vaults/default', [
      { path: noteA.path, title: noteA.title, excerpt: 'Alpha', tags: [], modifiedAt: noteA.modifiedAt, size: 120, folder: 'topics' },
      { path: noteB.path, title: noteB.title, excerpt: 'Beta', tags: [], modifiedAt: noteB.modifiedAt, size: 120, folder: 'topics' },
    ], [])

    await withNotesHost({ locale: 'en', hostedSidebar: true, metaRev: 0, onAction: (id, input) => id === 'index' ? structuredClone(multiIndex) : id === 'read' ? structuredClone(input['path'] === noteB.path ? noteB : noteA) : {} }, { path: noteA.path }, async ({ host, pane, openNote }) => {
      await openNote(noteB.path)
      const surfaces = [...host.querySelectorAll<HTMLElement>('.notes-reader-surface')]
      assert.equal(surfaces.length, 2)
      const [alphaSurface, betaSurface] = ['Alpha Doc', 'Beta Doc'].map((t) => surfaces.find((s) => (s.querySelector('h1.notes-doc-title')?.textContent ?? '') === t)!)

      const scrolled: HTMLElement[] = []
      const addH2 = (s: HTMLElement, text: string) => { const h2 = Object.assign(document.createElement('h2'), { textContent: text, id: text.toLowerCase().replaceAll(' ', '-') }); h2.scrollIntoView = (() => void scrolled.push(h2)) as typeof h2.scrollIntoView; s.querySelector('.notes-markdown-body')!.appendChild(h2); return h2 }
      const alphaH2 = addH2(alphaSurface!, 'Shared Section'); addH2(alphaSurface!, 'Alpha Deep')
      const betaH2 = addH2(betaSurface!, 'Shared Section'); addH2(betaSurface!, 'Beta Deep')
      const clickOutlineShared = async (doc: string) => {
        await actClick(pane().querySelector('[data-notes-outline-trigger="true"]'))
        assert.ok((pane().querySelector('[data-outline-top="true"]')?.textContent ?? '').includes(doc))
        await actClick(findByText(pane(), '.notes-outline-item[data-heading-id]', 'Shared Section'))
      }

      await clickOutlineShared('Beta Doc'); assert.equal(scrolled.length, 1); assert.ok(scrolled[0] === betaH2)
      await actClick(findTabTrigger(host, 'Alpha Doc')); await flushAct(1)
      await clickOutlineShared('Alpha Doc'); assert.equal(scrolled.length, 2); assert.ok(scrolled[1] === alphaH2)
    })
  })

  test('Vault autoCommit switches in Manage/Link drawers and quiet History panel without auto-commit banners', async () => {
    const vaultsList = [makeVault('default', 'Default Vault', '/vaults/default', { autoCommit: true }), makeVault('ext-own', 'Own Repo', '/vaults/own', { autoCommit: false }), makeVault('ext-parent', 'Parent Repo', '/repo/notes', { autoCommit: false })]
    let historyScenario: 'own-off-empty' | 'parent-off' = 'own-off-empty'
    const crud = createVaultCrudHandler(vaultsList, {
      newId: 'linked-new', defaultLabel: 'Linked New',
      onIndex: (v) => singleNoteIndex(v === 'ext-own' ? '/vaults/own' : v === 'ext-parent' ? '/repo/notes' : '/vaults/default', 'doc.md', 'Vault Note'),
      onRead: (v) => ({ vault: v, ...makeNoteFixture('doc.md', 'Vault Note', '---\ntitle: "Vault Note"\n---\n\nBody.\n', { size: 36, sha256: 'sha-doc-1' }), tags: [] }),
      onExtra: (id) => id === 'history' ? { gitAvailable: true, canInitGit: false, autoCommit: historyScenario === 'own-off-empty' ? Boolean((vaultsList.find((v) => v['id'] === 'ext-own') as Record<string, unknown> | undefined)?.['autoCommit']) : false, isOwnRepo: historyScenario === 'own-off-empty', entries: [] } : {},
    })
    setBuiltinClientStub({ docs: { meta: { rev: 0 }, sources: { vaults: vaultsList.slice(1) } }, conversations: [] })

    await withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, onAction: crud.onAction }, { vault: 'ext-own', path: 'doc.md' }, async ({ stageHost, sidebarSlot, harness }) => {
      await settle(); await openSwitcherAndPick(sidebarSlot!, 'Manage vaults')
      const switches = [...stageHost.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
      assert.ok(switches.length === 2 && switches[0]!.getAttribute('aria-checked') === 'false' && (stageHost.textContent ?? '').includes('Requires this folder to be its own Git repository'))

      await clickAndSettle(switches[0])
      assert.deepEqual(crud.updatedCalls.at(-1), { id: 'ext-own', autoCommit: true })
      assert.match(stageHost.querySelector('[role="dialog"] .callout-ok [role="status"]')?.textContent ?? '', /Enabled auto-commit/)
      assert.deepEqual(harness.logs.notices, [])
      await clickAndSettle(stageHost.querySelectorAll('button[role="switch"]')[0])
      assert.deepEqual(crud.updatedCalls.at(-1), { id: 'ext-own', autoCommit: false })
      assert.match(stageHost.querySelector('[role="dialog"] .callout-ok [role="status"]')?.textContent ?? '', /Disabled auto-commit/)
      assert.deepEqual(harness.logs.notices, [])

      await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
      const linkSwitch = stageHost.querySelector<HTMLButtonElement>('button[role="switch"]')!
      assert.equal(linkSwitch.getAttribute('aria-checked'), 'false')
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="/path/to/your/notes"]')!, '/vaults/new-auto')
      await clickAndSettle(linkSwitch); await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
      assert.ok(crud.addedCalls.length === 1 && crud.addedCalls[0]!['autoCommit'] === true)

      await openSwitcherAndPick(sidebarSlot!, 'Own Repo'); await clickAndSettle(findCardMain(stageHost, 'Vault Note'))
      const menuTrigger = queryTabMenuBtn(stageHost)
      const waitForHistory = async (): Promise<HTMLElement> => {
        await waitForCondition(() => stageHost.querySelector('.notes-history-panel')?.textContent?.includes('No recorded revisions yet') === true)
        return stageHost.querySelector<HTMLElement>('.notes-history-panel')!
      }
      const openHistoryFromMenu = async (): Promise<HTMLElement> => {
        await openDropdownMenu(menuTrigger)
        await waitForCondition(() => menuTrigger.getAttribute('aria-expanded') === 'true' && stageHost.querySelector('[role="menu"]') !== null)
        await clickMenuItemByText(stageHost, 'Version History')
        return waitForHistory()
      }
      const closeHistory = async (panel: HTMLElement, focusTarget: HTMLElement): Promise<void> => {
        await actClick(panel.querySelector('button[aria-label="Close"]'))
        await waitForCondition(() => !panel.isConnected && document.activeElement === focusTarget)
        assert.equal(menuTrigger.getAttribute('aria-expanded'), 'false')
      }

      const ownHistory = await openHistoryFromMenu()
      assert.ok(!ownHistory.textContent?.includes('Auto-commit is off for this vault'))
      assert.ok(![...ownHistory.querySelectorAll('button')].some((b) => b.textContent?.includes('Enable auto-commit')))
      await closeHistory(ownHistory, menuTrigger)

      historyScenario = 'parent-off'
      const parentHistory = await openHistoryFromMenu()
      assert.ok(!parentHistory.textContent?.includes('inside a parent Git repository'))
      assert.ok(![...parentHistory.querySelectorAll('button')].some((b) => b.textContent?.includes('Enable auto-commit')))
      await closeHistory(parentHistory, menuTrigger)

      const edit = buttonByText(stageHost, 'Edit')
      await act(async () => { edit.focus(); dispatchNotesCommand('note-history') })
      await closeHistory(await waitForHistory(), edit)
      assert.equal(harness.logs.actions.filter((action) => action.actionId === 'history').length, 3)
    })
  })
})
