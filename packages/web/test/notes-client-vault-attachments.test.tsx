/**
 * `builtin:notes` client DOM tests — New Note flows, edit-mode attachment Undo/orphan cleanup, Multi-Vault UI, and Phase 2 Knowledge Hub.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import { act } from 'react'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  EMOJI_RE,
  MODIFIED_LINKED_MS,
  MODIFIED_OVERVIEW_MS,
  SAMPLE_INDEX,
  actClick,
  actType,
  buttonByText,
  clickAndSettle,
  clickMenuItemByText,
  createNotesMemoryActions,
  findTabTrigger,
  flushAct,
  loadNotesComponents,
  makeNoteFixture,
  noteLineMeta,
  openDropdownMenu,
  setWysiwygBody,
  settle,
  waitForCondition,
  waitForProseMirror,
  withNotesMounted,
  type NotesHarnessOptions,
  type SampleNoteFixture,
} from './helpers/notes-client-harness.js'

const makeAssetEntry = (path: string, referencedBy: string[]) => ({
  path,
  name: path.split('/').at(-1)!,
  mime: 'image/png',
  inlineSafe: true,
  size: 10,
  modifiedAt: 1,
  existsOnDisk: true,
  referencedBy,
})

const openSwitcherAndPick = async (sidebarSlot: ParentNode, label: string): Promise<void> => {
  await clickAndSettle(sidebarSlot.querySelector('.notes-vault-switcher-trigger'))
  const item = [...document.querySelectorAll('.popover-item')].find((el) => (el.textContent ?? '').includes(label))
  assert.ok(item !== undefined, `Expected vault switcher item "${label}"`)
  await clickAndSettle(item)
}

const findCardMain = (scope: ParentNode, text: string): HTMLButtonElement => {
  const found = [...scope.querySelectorAll('.notes-card-main')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected card "${text}"`)
  return found as HTMLButtonElement
}

describe('notes-client-vault-attachments', () => {
  let resetNotesCacheForTests: () => void = () => {}

  beforeAll(async () => {
    await loadNotesComponents()
    const cacheMod = await importBuiltinClientModule('builtin:notes', 'notes-cache.ts')
    resetNotesCacheForTests = cacheMod['resetNotesCacheForTests'] as () => void
  })

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    resetNotesCacheForTests()
  })

  test('New Note entries: Topbar CTA (honors folder filter), empty Vault/Folder CTAs, and ?create=1 StrictMode-safe deep link', async () => {
    let seq = 0
    const createdPayloads: Array<Record<string, unknown>> = []
    const noteStore: Record<string, SampleNoteFixture> = {}
    const createNote = (input: Record<string, unknown>) => {
      seq += 1
      createdPayloads.push(input)
      const dir = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
      const newPath = `${dir}/note-${seq}.md`
      const doc = makeNoteFixture(newPath, `note-${seq}`, '---\ntitle: ""\n---\n\n', {
        modifiedAt: MODIFIED_OVERVIEW_MS + seq * 1000,
        sha256: `sha-new-${seq}`,
      })
      noteStore[newPath] = doc
      return structuredClone(doc)
    }
    const emptyOpts = (strictMode = false): NotesHarnessOptions & { metaRev: number } => ({
      locale: 'en',
      hostedSidebar: true,
      strictMode,
      autoSaveDelayMs: 60_000,
      metaRev: 1,
      onAction: (actionId, input) => {
        if (actionId === 'index') return { vaultDir: '/tmp-vault/notes', notes: [], tree: [], tags: [] }
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'create') return createNote(input)
        return {}
      },
    })

    await withNotesMounted(emptyOpts(false), {}, async ({ stageHost, getParams }) => {
      const emptyBtns = [...stageHost.querySelectorAll('.empty-state button')]
      assert.ok(emptyBtns.some((b) => (b.textContent ?? '').includes('New Note')))
      assert.ok(emptyBtns.some((b) => (b.textContent ?? '').includes('Assistant')))
      await clickAndSettle(emptyBtns.find((b) => (b.textContent ?? '').includes('New Note')))
      assert.equal(seq, 1)
      assert.deepEqual(createdPayloads[0], { title: 'Untitled' })
      assert.equal(getParams()['path'], 'inbox/2026-12/note-1.md')
    })

    const mem = createNotesMemoryActions({ notes: noteStore, onCreate: (input) => createNote(input) })
    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { folder: 'projects' },
      async ({ stageHost, getParams }) => {
        await clickAndSettle(buttonByText(stageHost, 'New Note'))
        assert.equal(seq, 2)
        assert.deepEqual(createdPayloads[1], { folder: 'projects', title: 'Untitled' })
        assert.equal(getParams()['path'], 'projects/note-2.md')
      },
    )

    await withNotesMounted(emptyOpts(true), { create: '1', folder: 'topics/notes' }, async ({ getParams }) => {
      await waitForCondition(() => seq === 3)
      await settle()
      assert.equal(seq, 3)
      assert.deepEqual(createdPayloads[2], { folder: 'topics/notes', title: 'Untitled' })
      assert.equal(getParams()['create'], undefined)
      assert.equal(getParams()['path'], 'topics/notes/note-3.md')
    })
  })

  test('Edit-mode attachment removal supports Undo across auto-save, cleans orphans only on Done (protecting shared & open-draft refs), reclaims removed session uploads, and cascade-deletes via ConfirmDialog precheck', async () => {
    const noteAPath = 'topics/guide-a.md'
    const noteBPath = 'topics/draft-b.md'
    const noteCPath = 'topics/note-c.md'
    const soloAsset = 'assets/2026-12/solo.png'
    const sharedSavedAsset = 'assets/2026-12/shared-saved.png'
    const sharedDraftAsset = 'assets/2026-12/shared-draft.png'

    const notesDb: Record<string, SampleNoteFixture> = {
      [noteAPath]: makeNoteFixture(
        noteAPath,
        'Guide A',
        `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})\n\n![SharedDraft](../${sharedDraftAsset})`,
        { size: 160, sha256: 'sha-guide-a-1' },
      ),
      [noteBPath]: makeNoteFixture(noteBPath, 'Draft B', '# Draft B\n\nInitial text.', {
        modifiedAt: MODIFIED_LINKED_MS,
        size: 64,
        sha256: 'sha-draft-b-1',
      }),
      [noteCPath]: makeNoteFixture(noteCPath, 'Note C', `# Note C\n\n![Solo](../${soloAsset})`, {
        modifiedAt: MODIFIED_LINKED_MS - 1000,
        size: 64,
        sha256: 'sha-note-c-1',
      }),
    }
    const customIndex = {
      vaultDir: '/tmp-vault/notes',
      notes: Object.values(notesDb).map((n) => ({
        path: n.path,
        title: n.title,
        excerpt: 'Text',
        tags: [],
        modifiedAt: n.modifiedAt,
        size: n.size,
        folder: 'topics',
      })),
      tree: [{ name: 'topics', path: 'topics', kind: 'dir', count: 3, children: [] }],
      tags: [],
    }

    const deletedAssetCalls: Array<{ path: string; force?: boolean }> = []
    const deleteNoteCalls: Array<Record<string, unknown>> = []
    const saveCalls: Array<Record<string, unknown>> = []
    const revokedUrls: string[] = []
    let uploadSeq = 0
    let saveSeq = 1
    let resolveListAssets!: (value: unknown) => void
    let listAssetsDeferred: Promise<unknown> | null = null

    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    let blobSeq = 0
    URL.createObjectURL = () => `blob:notes-lifecycle-${++blobSeq}`
    URL.revokeObjectURL = (url: string) => void revokedUrls.push(url)

    try {
      await withNotesMounted(
        {
          locale: 'en',
          isSplit: false,
          hostedSidebar: true,
          autoSaveDelayMs: 60,
          metaRev: 0,
          onAction: async (actionId, input) => {
            if (actionId === 'index') return structuredClone(customIndex)
            if (actionId === 'read') return structuredClone(notesDb[String(input['path'] ?? '')])
            if (actionId === 'save') {
              saveCalls.push(structuredClone(input))
              const p = String(input['path'] ?? '')
              const content = String(input['content'] ?? '')
              const nextSha = `sha-${p}-${++saveSeq}`
              if (notesDb[p] !== undefined) notesDb[p] = {
                ...notesDb[p],
                content,
                ...noteLineMeta(content),
                sha256: nextSha,
              }
              return { path: p, content, sha256: nextSha, modifiedAt: Date.now(), size: content.length }
            }
            if (actionId === 'delete_asset') {
              const assetPath = String(input['path'] ?? '')
              const force = input['force'] === true
              deletedAssetCalls.push({ path: assetPath, ...(force ? { force } : {}) })
              if (!force && assetPath === sharedSavedAsset) throw new Error(`Asset '${assetPath}' is still referenced`)
              return { path: assetPath, deleted: true }
            }
            if (actionId === 'list_assets') {
              if (listAssetsDeferred !== null) return listAssetsDeferred
              const assets =
                String(input['notePath'] ?? '') === noteCPath
                  ? [makeAssetEntry(soloAsset, [noteCPath])]
                  : [
                    makeAssetEntry(soloAsset, [noteAPath]),
                    makeAssetEntry(sharedSavedAsset, [noteAPath, 'topics/other-saved.md']),
                  ]
              return { vaultDir: '/tmp-vault/notes', referenceScanComplete: true, assets }
            }
            if (actionId === 'delete') {
              deleteNoteCalls.push(structuredClone(input))
              return {
                path: String(input['path'] ?? ''),
                deleted: true,
                deletedAssets: input['deleteOrphanAssets'] === true ? [soloAsset] : [],
                retainedAssets: [],
              }
            }
            return {}
          },
          onFetchRoute: async (routePath, init) => {
            if ((init?.method ?? 'GET') === 'GET' && routePath.startsWith('/assets?')) {
              return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                status: 200,
                headers: { 'content-type': 'image/png', 'content-disposition': 'inline' },
              })
            }
            if (init?.method === 'POST' && routePath.startsWith('/assets?')) {
              uploadSeq += 1
              const name = new URL(routePath, 'http://localhost').searchParams.get('name') ?? `up-${uploadSeq}.png`
              const storedPath = `assets/2026-12/20261204-09000${uploadSeq}-${name}`
              return new Response(
                JSON.stringify({
                  path: storedPath,
                  name: storedPath.split('/').at(-1),
                  mime: 'image/png',
                  inlineSafe: true,
                  size: 8,
                  sha256: `sha-up-${uploadSeq}`,
                  modifiedAt: Date.now(),
                  relativePath: `../${storedPath}`,
                  markdownLink: `![${name}](../${storedPath})`,
                }),
                { status: 201, headers: { 'content-type': 'application/json' } },
              )
            }
            return new Response('{}', { status: 404 })
          },
        },
        { path: noteAPath },
        async ({ stageHost, harness }) => {
          const activeSurface = (): HTMLElement => {
            const surface = [...stageHost.querySelectorAll('.notes-reader-surface')].find(
              (el) => (el as HTMLElement).style.display !== 'none',
            ) as HTMLElement | undefined
            assert.ok(surface !== undefined)
            return surface
          }
          await settle()

          await actClick(stageHost.querySelector('.notes-list-tab-btn'))
          await clickAndSettle(findCardMain(stageHost, 'Draft B'))
          await actClick(buttonByText(stageHost, 'Edit'))
          await waitForProseMirror(activeSurface())
          await setWysiwygBody(activeSurface(), `# Draft B\n\n![InDraft](../${sharedDraftAsset})`)

          await actClick(findTabTrigger(stageHost, 'Guide A'))
          await actClick(buttonByText(stageHost, 'Edit'))
          await waitForProseMirror(activeSurface())

          const editStrip = activeSurface().querySelector('.notes-wysiwyg-attachments')
          assert.ok(editStrip !== null && editStrip.querySelectorAll('.notes-attachment-item').length === 3)

          const fileInput = activeSurface().querySelector('input.helmx-md-file-input') as HTMLInputElement
          const tempUpload = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'temp-up.png', { type: 'image/png' })
          Object.defineProperty(fileInput, 'files', { value: [tempUpload], configurable: true })
          await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })))
          await settle()
          assert.equal(activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length, 4)

          await actClick(activeSurface().querySelector('button[aria-label="Remove attachment solo.png"]'))
          assert.equal(activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length, 3)
          await waitForCondition(() => saveCalls.some((c) => c['path'] === noteAPath))
          assert.equal(deletedAssetCalls.length, 0)

          await actClick(activeSurface().querySelector('button[aria-label="Undo"]'))
          assert.equal(activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length, 4)

          await actClick(activeSurface().querySelector('button[aria-label*="temp-up.png"]'))
          await actClick(buttonByText(stageHost, 'Done'))
          await waitForCondition(
            () => activeSurface().querySelector('h1.notes-doc-title') !== null && deletedAssetCalls.length === 1,
          )
          await settle()
          assert.deepEqual(deletedAssetCalls, [{ path: 'assets/2026-12/20261204-090001-temp-up.png' }])
          deletedAssetCalls.length = 0
          revokedUrls.length = 0

          await actClick(buttonByText(stageHost, 'Edit'))
          await waitForProseMirror(activeSurface())
          for (const name of ['solo.png', 'shared-saved.png', 'shared-draft.png']) {
            await actClick(activeSurface().querySelector(`button[aria-label="Remove attachment ${name}"]`))
          }
          assert.ok(activeSurface().querySelector('.notes-wysiwyg-attachments') === null)

          await actClick(buttonByText(stageHost, 'Done'))
          await waitForCondition(() => activeSurface().querySelector('h1.notes-doc-title') !== null)
          await settle()

          const noteASaves = saveCalls.filter((c) => c['path'] === noteAPath)
          assert.ok(noteASaves.length >= 1 && noteASaves.every((c) => !('pruneRemovedAssets' in c)))
          assert.deepEqual(deletedAssetCalls.map((c) => c.path), [soloAsset, sharedSavedAsset])
          assert.equal(deletedAssetCalls.every((c) => c.force === undefined), true)
          assert.ok(revokedUrls.length >= 1)
          assert.ok(harness.logs.notices.some((n) => n.message.includes('removed 1 unused attachment')))

          const updatedGuideA = `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})`
          notesDb[noteAPath] = { ...notesDb[noteAPath]!, content: updatedGuideA, ...noteLineMeta(updatedGuideA) }
          await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
          await clickMenuItemByText(document.body, 'Reload from disk')
          await settle()

          listAssetsDeferred = new Promise((resolve) => {
            resolveListAssets = resolve
          })
          await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
          await clickMenuItemByText(document.body, 'Delete')
          await flushAct(1)
          assert.ok((stageHost.textContent ?? '').includes('Checking attachment references'))
          assert.equal((stageHost.querySelector('button.btn-danger') as HTMLButtonElement).disabled, true)

          resolveListAssets({
            vaultDir: '/tmp-vault/notes',
            referenceScanComplete: true,
            assets: [
              makeAssetEntry(soloAsset, [noteAPath]),
              makeAssetEntry(sharedSavedAsset, [noteAPath, 'topics/other-saved.md']),
            ],
          })
          listAssetsDeferred = null
          await settle()

          assert.ok((stageHost.textContent ?? '').includes('Also delete 1 orphan attachment(s) referenced only by this note'))
          assert.ok((stageHost.textContent ?? '').includes('solo.png'))
          assert.ok((stageHost.textContent ?? '').includes('1 other attachment(s) are still referenced elsewhere'))

          const orphanCheckbox = stageHost.querySelector('button[role="checkbox"]') as HTMLButtonElement
          assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'true')
          await actClick(orphanCheckbox)
          assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'false')
          await actClick(orphanCheckbox)
          assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'true')

          const finalConfirmBtn = stageHost.querySelector('button.btn-danger') as HTMLButtonElement
          assert.equal(finalConfirmBtn.disabled, false)
          await clickAndSettle(finalConfirmBtn)
          assert.deepEqual(
            deleteNoteCalls,
            [{ path: noteAPath, deleteOrphanAssets: true, excludeAssets: [sharedDraftAsset] }],
          )

          await actClick(stageHost.querySelector('.notes-list-tab-btn'))
          await clickAndSettle(findCardMain(stageHost, 'Note C'))
          await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
          await clickMenuItemByText(document.body, 'Delete')
          await settle()
          const optOutCheckbox = stageHost.querySelector('button[role="checkbox"]') as HTMLButtonElement
          await actClick(optOutCheckbox)
          assert.equal(optOutCheckbox.getAttribute('aria-checked'), 'false')
          await clickAndSettle(stageHost.querySelector('button.btn-danger'))
          assert.deepEqual(deleteNoteCalls[1], { path: noteCPath })
        },
      )
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  test('Multi-Vault UI: Vault Switcher, persisted active vault & ?vault= sync, dirty flush before switch, README.md session isolation, Link Folder & Manage Vaults drawers, and external Ask AI reference', async () => {
    const vaultsList = [
      { id: 'default', label: 'Default Vault', path: '/vaults/default', isDefault: true, exists: true },
      { id: 'work', label: 'Work Docs', path: '/vaults/work', isDefault: false, exists: true },
    ]
    const defaultReadme = makeNoteFixture('README.md', 'Default Readme', '---\ntitle: "Default Readme"\n---\n\nDefault body.', {
      size: 64,
      sha256: 'sha-default-readme',
    })
    const workReadme = makeNoteFixture('README.md', 'Work Readme', '---\ntitle: "Work Readme"\n---\n\nWork body.', {
      modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
      size: 60,
      sha256: 'sha-work-readme',
    })
    const savedCalls: Array<Record<string, unknown>> = []
    const addedCalls: Array<Record<string, unknown>> = []
    const updatedCalls: Array<Record<string, unknown>> = []
    const removedCalls: Array<Record<string, unknown>> = []

    setBuiltinClientStub({ docs: { meta: { rev: 0 }, sources: { vaults: [vaultsList[1]] } }, conversations: [] })
    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        onAction: (actionId, input) => {
          const vault = String(input['vault'] ?? 'default')
          if (actionId === 'vaults') return { vaults: structuredClone(vaultsList) }
          if (actionId === 'index') {
            if (vault === 'personal') return { vaultDir: '/vaults/personal', notes: [], tree: [], tags: [] }
            const note = vault === 'work' ? workReadme : defaultReadme
            return {
              vaultDir: vault === 'work' ? '/vaults/work' : '/vaults/default',
              notes: [{
                path: 'README.md',
                title: note.title,
                excerpt: 'Body.',
                tags: [],
                modifiedAt: note.modifiedAt,
                size: note.size,
                folder: '',
              }],
              tree: [{
                name: 'README.md',
                path: 'README.md',
                kind: 'file',
                title: note.title,
                modifiedAt: note.modifiedAt,
              }],
              tags: [],
            }
          }
          if (actionId === 'read') return structuredClone(vault === 'work' ? workReadme : defaultReadme)
          if (actionId === 'save') {
            savedCalls.push(structuredClone(input))
            const target = vault === 'work' ? workReadme : defaultReadme
            target.content = String(input['content'] ?? '')
            target.sha256 = vault === 'work' ? 'sha-work-readme-2' : 'sha-default-readme-2'
            return {
              path: 'README.md',
              content: target.content,
              sha256: target.sha256,
              modifiedAt: Date.now(),
              size: target.content.length,
            }
          }
          if (actionId === 'add_vault') {
            addedCalls.push(structuredClone(input))
            const created = {
              id: 'personal',
              label: String(input['label'] ?? 'Personal'),
              path: String(input['path']),
              isDefault: false,
              exists: true,
              autoCommit: input['autoCommit'] === true,
            }
            vaultsList.push(created)
            return structuredClone(created)
          }
          if (actionId === 'update_vault') {
            updatedCalls.push(structuredClone(input))
            const target = vaultsList.find((v) => v.id === input['id'])!
            if (typeof input['label'] === 'string') target.label = input['label']
            if (typeof input['autoCommit'] === 'boolean') (target as { autoCommit?: boolean }).autoCommit = input['autoCommit']
            return structuredClone(target)
          }
          if (actionId === 'remove_vault') {
            removedCalls.push(structuredClone(input))
            const idx = vaultsList.findIndex((v) => v.id === input['id'])
            if (idx >= 0) vaultsList.splice(idx, 1)
            return { id: String(input['id']), removed: true }
          }
          return {}
        },
      },
      { path: 'README.md' },
      async ({ stageHost, sidebarSlot, getParams, harness }) => {
        assert.ok(sidebarSlot !== null && (stageHost.textContent ?? '').includes('Default body.'))
        assert.equal(EMOJI_RE.test(sidebarSlot.textContent ?? ''), false)

        await actClick(buttonByText(stageHost, 'Edit'))
        await waitForProseMirror(stageHost)
        await setWysiwygBody(stageHost, 'Updated default body before switching vault.')

        await openSwitcherAndPick(sidebarSlot, 'Work Docs')
        assert.equal(savedCalls.length, 1)
        assert.equal(savedCalls[0]!['vault'], undefined)
        assert.equal(getParams()['vault'], 'work')

        await clickAndSettle(findCardMain(stageHost, 'Work Readme'))
        assert.ok((stageHost.textContent ?? '').includes('Work body.'))

        const tabMenuBtn = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
        await openDropdownMenu(tabMenuBtn)
        await clickMenuItemByText(document.body, 'Ask AI')
        await waitForCondition(() => document.activeElement === tabMenuBtn)
        assert.deepEqual(harness.logs.standbyCalls[0], {
          profileId: 'notes',
          options: {
            split: true,
            references: [
              {
                provider: 'builtin:notes',
                id: 'work:README.md',
                label: 'Work Readme',
                hint: 'Work Docs · README.md',
                icon: 'file-text',
                target: 'screen:builtin:notes/library?vault=work&path=README.md',
              },
            ],
          },
        })

        await openSwitcherAndPick(sidebarSlot, 'Link folder')
        await actType(
          stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement,
          '/vaults/personal',
        )
        await actType(
          stageHost.querySelector('input[placeholder="Defaults to folder name"]') as HTMLInputElement,
          'Personal KB',
        )
        await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
        assert.deepEqual(addedCalls, [{ path: '/vaults/personal', label: 'Personal KB' }])
        assert.equal(getParams()['vault'], 'personal')

        await openSwitcherAndPick(sidebarSlot, 'Manage vaults')
        const renameBtns = [...stageHost.querySelectorAll('button[aria-label="Rename"]')] as HTMLButtonElement[]
        assert.equal(renameBtns.length, 2)
        await actClick(renameBtns[1])
        await actType(stageHost.querySelector('input[aria-label="Vault display name"]') as HTMLInputElement, 'My KB')
        await clickAndSettle(buttonByText(stageHost, 'Save'))
        assert.deepEqual(updatedCalls, [{ id: 'personal', label: 'My KB' }])

        const unlinkBtns = [...stageHost.querySelectorAll('button[aria-label="Unlink"]')] as HTMLButtonElement[]
        await clickAndSettle(unlinkBtns[1])
        assert.ok((stageHost.textContent ?? '').includes('NOT be deleted'))
        await clickAndSettle(buttonByText(stageHost, 'Unlink'))
        assert.deepEqual(removedCalls, [{ id: 'personal' }])
        assert.equal(getParams()['vault'], undefined)
      },
    )
  })

  test('Phase 2 Knowledge Hub UI wiring: client.tsx exports, standard conversation:<id> link navigation, Outline popover, Backlinks, History CAS restore, and double-click never enters edit', async () => {
    const clientMod = await importBuiltinClientModule('builtin:notes', 'client.tsx')
    assert.equal(typeof clientMod['NotesLibraryScreen'], 'function')
    assert.equal(typeof clientMod['ComposerCaptureMenuItem'], 'function')

    const noteContent =
      '## Overview\n\nCore architecture paragraph for reading and editing.\n\n## Details\n\nDetailed design notes.\n\n> 来源：[对话 #42](conversation:42)'
    const saveCalls: Array<Record<string, unknown>> = []

    await withNotesMounted(
      {
        onAction(actionId, input) {
          if (actionId === 'vaults') {
            return { vaults: [{
              id: 'default',
              label: 'Default Vault',
              path: '/vaults/default',
              isDefault: true,
              exists: true,
            }] }
          }
          if (actionId === 'index') {
            return {
              vaultDir: '/vaults/default',
              notes: [
                {
                  path: 'topics/overview.md',
                  title: 'Architecture Spec',
                  excerpt: 'Core architecture paragraph.',
                  modifiedAt: 1_710_000_000_000,
                  size: noteContent.length,
                  folder: 'topics',
                },
                {
                  path: 'topics/linked.md',
                  title: 'Linked Reference',
                  excerpt: 'Mentions Architecture Spec.',
                  modifiedAt: 1_709_000_000_000,
                  size: 64,
                  folder: 'topics',
                },
              ],
              tree: [
                {
                  name: 'topics',
                  path: 'topics',
                  kind: 'dir',
                  count: 2,
                  children: [
                    {
                      name: 'overview.md',
                      path: 'topics/overview.md',
                      kind: 'file',
                      title: 'Architecture Spec',
                      modifiedAt: 1_710_000_000_000,
                    },
                    {
                      name: 'linked.md',
                      path: 'topics/linked.md',
                      kind: 'file',
                      title: 'Linked Reference',
                      modifiedAt: 1_709_000_000_000,
                    },
                  ],
                },
              ],
            }
          }
          if (actionId === 'read' && input['path'] === 'topics/overview.md') {
            return {
              ...makeNoteFixture('topics/overview.md', 'Architecture Spec', noteContent, {
                modifiedAt: 1_710_000_000_000,
                sha256: 'sha-current-v2',
              }),
              backlinks: [{
                vault: 'default',
                path: 'topics/linked.md',
                title: 'Linked Reference',
                excerpt: 'Mentions Architecture Spec.',
              }],
            }
          }
          if (actionId === 'history') {
            return {
              gitAvailable: true,
              canInitGit: false,
              autoCommit: true,
              isOwnRepo: true,
              entries: [
                {
                  rev: 'aaaaaaa111111111111111111111111111111111',
                  shortRev: 'aaaaaaa',
                  date: '2026-12-04T10:00:00Z',
                  timestamp: 1_710_000_000_000,
                  author: 'Tester',
                  subject: 'Initial architecture spec',
                },
              ],
            }
          }
          if (actionId === 'revision') {
            return {
              rev: String(input['rev'] ?? ''),
              path: String(input['path'] ?? ''),
              content: 'Old historical version.\n',
            }
          }
          if (actionId === 'save') {
            saveCalls.push(structuredClone(input))
            const content = String(input['content'] ?? '')
            return {
              path: String(input['path'] ?? ''),
              content,
              sha256: 'sha-restored-v3',
              modifiedAt: Date.now(),
              size: content.length,
            }
          }
          return {}
        },
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, harness }) => {
        await settle()
        const convLink = [...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === 'conversation:42')
        assert.ok(convLink !== undefined)
        await actClick(convLink)
        assert.equal(harness.logs.splitScreens.at(-1), 'conversation:42')

        assert.ok(stageHost.querySelector('.notes-doc-header-controls') === null)
        assert.ok(stageHost.querySelector('.notes-reader-body [data-notes-outline-trigger="true"]') === null)
        const outlineBtn = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-trailing [data-notes-outline-trigger="true"]')
        assert.ok(outlineBtn !== null && outlineBtn.querySelector('.notes-outline-count') !== null)

        const backlinksSection = stageHost.querySelector('.notes-backlinks-section')
        assert.ok(backlinksSection !== null)
        assert.ok((backlinksSection.textContent ?? '').includes('Mentioned by (1)'))
        assert.ok((backlinksSection.textContent ?? '').includes('Linked Reference'))

        await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
        await clickMenuItemByText(document.body, 'Version History')
        await settle()
        assert.ok((stageHost.textContent ?? '').includes('Initial architecture spec'))

        await clickAndSettle(buttonByText(stageHost, 'Restore this version'))
        await clickAndSettle(buttonByText(stageHost, 'Restore version'))
        assert.equal(saveCalls.length, 1)
        assert.equal(saveCalls[0]!['expectedSha256'], 'sha-current-v2')

        const closeDrawerBtn = stageHost.querySelector('button[aria-label="Close"]')
        if (closeDrawerBtn !== null) await actClick(closeDrawerBtn)

        const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement
        const prosePara = document.createElement('p')
        prosePara.textContent = 'Core architecture paragraph for reading and editing.'
        mdBody.appendChild(prosePara)
        const dblWithPointer = async (pointerType: 'touch' | 'pen' | 'mouse') => {
          const evt = new Event('pointerdown', { bubbles: true })
          Object.defineProperty(evt, 'pointerType', { value: pointerType })
          await act(async () => {
            prosePara.dispatchEvent(evt)
            prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          })
          await settle()
        }
        await dblWithPointer('touch')
        assert.ok(stageHost.querySelector('.notes-editor-wrap') === null)
        await dblWithPointer('pen')
        assert.ok(stageHost.querySelector('.notes-editor-wrap') === null)
        await dblWithPointer('mouse')
        assert.ok(stageHost.querySelector('.notes-editor-wrap') === null, 'mouse double-click must NOT enter edit mode')
        assert.ok(stageHost.querySelector('.notes-markdown-body') !== null)
      },
    )
  })

  test('Remote-node Vault UI: node Select picker, <nodeId> · <path> prefix + Offline badge, and clean offline EmptyState', async () => {
    const addedCalls: Array<Record<string, unknown>> = []
    const vaultsList = [
      {
        id: 'default',
        label: 'My Notes',
        nodeId: 'local',
        path: '/vaults/default',
        isDefault: true,
        exists: true,
        online: true,
      },
      {
        id: 'remote-kb',
        label: 'Remote KB',
        nodeId: 'gpu-box',
        path: '/srv/kb',
        isDefault: false,
        exists: true,
        online: true,
      },
      {
        id: 'offline-kb',
        label: 'Offline KB',
        nodeId: 'mac-mini',
        path: '/Users/dev/kb',
        isDefault: false,
        exists: false,
        online: false,
      },
    ]
    setBuiltinClientStub({
      docs: { meta: { rev: 0 }, sources: { vaults: vaultsList.slice(1) } },
      conversations: [],
      hostNodes: [
        { id: 'local', kind: 'local', online: true },
        { id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu-box.lan' },
        { id: 'mac-mini', kind: 'byom', online: false, hostname: 'mac-mini.lan' },
      ],
    })

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        onAction: (actionId, input) => {
          const vault = String(input['vault'] ?? 'default')
          if (actionId === 'vaults') return { vaults: structuredClone(vaultsList) }
          if (actionId === 'index') {
            if (vault === 'offline-kb') {
              throw Object.assign(new Error("Node 'mac-mini' is offline"), { code: 'node_offline', status: 409 })
            }
            const title = vault === 'remote-kb' ? 'Remote Readme' : 'Local Readme'
            return {
              vaultDir: vault === 'remote-kb' ? '/srv/kb' : '/vaults/default',
              notes: [{
                path: 'README.md',
                title,
                excerpt: 'Body',
                tags: [],
                modifiedAt: Date.now(),
                size: 20,
                folder: '',
              }],
              tree: [{ name: 'README.md', path: 'README.md', kind: 'file', title, modifiedAt: Date.now() }],
              tags: [],
            }
          }
          if (actionId === 'add_vault') {
            addedCalls.push(structuredClone(input))
            const created = {
              id: 'remote-docs',
              label: String(input['label'] ?? 'Remote Docs'),
              nodeId: String(input['nodeId'] ?? 'local'),
              path: String(input['path']),
              isDefault: false,
              exists: true,
              online: true,
            }
            vaultsList.push(created)
            return structuredClone(created)
          }
          return {}
        },
      },
      {},
      async ({ stageHost, sidebarSlot }) => {
        await clickAndSettle(sidebarSlot!.querySelector('.notes-vault-switcher-trigger'))
        const popoverText = document.body.textContent ?? ''
        assert.ok(popoverText.includes('gpu-box · /srv/kb') && popoverText.includes('mac-mini · /Users/dev/kb'))
        assert.ok(popoverText.includes('Offline'))

        const offlineItem = [...document.querySelectorAll('.popover-item')].find((el) => (el.textContent ?? '').includes('Offline KB'))
        await clickAndSettle(offlineItem)
        const offlineStageText = stageHost.textContent ?? ''
        assert.ok(offlineStageText.includes('Remote node is offline') && offlineStageText.includes('mac-mini'))
        assert.equal(EMOJI_RE.test(offlineStageText), false)

        await openSwitcherAndPick(sidebarSlot!, 'Link folder')
        assert.equal(stageHost.querySelectorAll('select').length, 0)
        const nodeSelectTrigger = stageHost.querySelector('[role="combobox"], button.ui-select-trigger, [data-select-trigger]')
        await clickAndSettle(nodeSelectTrigger)
        const gpuOption = [...document.querySelectorAll('[role="option"]')].find((el) => (el.textContent ?? '').includes('gpu-box'))
        await clickAndSettle(gpuOption)

        await actType(
          stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement,
          '/srv/remote-docs',
        )
        await actType(
          stageHost.querySelector('input[placeholder="Defaults to folder name"]') as HTMLInputElement,
          'Remote Docs',
        )
        await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
        assert.deepEqual(addedCalls, [{ nodeId: 'gpu-box', path: '/srv/remote-docs', label: 'Remote Docs' }])
      },
    )
  })

  test('Sticky TabStrip Outline stays isolated to the active visible tab across <Activity> multi-tab switches', async () => {
    const noteA = makeNoteFixture(
      'topics/alpha.md',
      'Alpha Doc',
      '---\ntitle: "Alpha Doc"\n---\n\n## Shared Section\n\nAlpha part 1.\n\n## Alpha Deep\n\nAlpha part 2.',
      { size: 120, sha256: 'sha-alpha' },
    )
    const noteB = makeNoteFixture(
      'topics/beta.md',
      'Beta Doc',
      '---\ntitle: "Beta Doc"\n---\n\n## Shared Section\n\nBeta part 1.\n\n## Beta Deep\n\nBeta part 2.',
      { modifiedAt: MODIFIED_LINKED_MS, size: 120, sha256: 'sha-beta' },
    )
    const multiIndex = {
      vaultDir: '/vaults/default',
      notes: [
        {
          path: noteA.path,
          title: noteA.title,
          excerpt: 'Alpha',
          tags: [],
          modifiedAt: noteA.modifiedAt,
          size: 120,
          folder: 'topics',
        },
        {
          path: noteB.path,
          title: noteB.title,
          excerpt: 'Beta',
          tags: [],
          modifiedAt: noteB.modifiedAt,
          size: 120,
          folder: 'topics',
        },
      ],
      tree: [
        {
          name: 'topics',
          path: 'topics',
          kind: 'dir',
          count: 2,
          children: [
            { name: 'alpha.md', path: noteA.path, kind: 'file', title: noteA.title, modifiedAt: noteA.modifiedAt },
            { name: 'beta.md', path: noteB.path, kind: 'file', title: noteB.title, modifiedAt: noteB.modifiedAt },
          ],
        },
      ],
      tags: [],
    }

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        metaRev: 0,
        onAction: (actionId, input) => {
          if (actionId === 'index') return structuredClone(multiIndex)
          if (actionId === 'read') return structuredClone(input['path'] === noteB.path ? noteB : noteA)
          return {}
        },
      },
      { path: noteA.path },
      async ({ stageHost }) => {
        await settle()
        await actClick(stageHost.querySelector('.notes-list-tab-btn'))
        await clickAndSettle(findCardMain(stageHost, 'Beta Doc'))

        const surfaces = [...stageHost.querySelectorAll('.notes-reader-surface')] as HTMLElement[]
        assert.equal(surfaces.length, 2)
        const alphaSurface = surfaces.find((s) => (s.querySelector('h1.notes-doc-title')?.textContent ?? '') === 'Alpha Doc')!
        const betaSurface = surfaces.find((s) => (s.querySelector('h1.notes-doc-title')?.textContent ?? '') === 'Beta Doc')!

        const scrolledTargets: HTMLElement[] = []
        const addHeading = (surface: HTMLElement, text: string): HTMLElement => {
          const h2 = document.createElement('h2')
          h2.textContent = text
          h2.scrollIntoView = (() => void scrolledTargets.push(h2)) as typeof h2.scrollIntoView
          surface.querySelector('.notes-reader-prose-host')!.appendChild(h2)
          return h2
        }
        const alphaH2Shared = addHeading(alphaSurface, 'Shared Section')
        addHeading(alphaSurface, 'Alpha Deep')
        const betaH2Shared = addHeading(betaSurface, 'Shared Section')
        addHeading(betaSurface, 'Beta Deep')

        const clickOutlineShared = async (expectedDoc: string) => {
          await actClick(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-trailing [data-notes-outline-trigger="true"]'))
          assert.ok((stageHost.querySelector('[data-outline-top="true"]')?.textContent ?? '').includes(expectedDoc))
          const opt = [...stageHost.querySelectorAll('.notes-outline-item[data-heading-id]')].find((el) =>
            (el.textContent ?? '').includes('Shared Section'),
          )
          await actClick(opt)
        }

        await clickOutlineShared('Beta Doc')
        assert.equal(scrolledTargets.length, 1)
        assert.ok(scrolledTargets[0] === betaH2Shared)

        await actClick(findTabTrigger(stageHost, 'Alpha Doc'))
        await flushAct(1)
        await clickOutlineShared('Alpha Doc')
        assert.equal(scrolledTargets.length, 2)
        assert.ok(scrolledTargets[1] === alphaH2Shared)
      },
    )
  })

  test('Vault autoCommit switches in Manage/Link drawers and History drawer states (off/enable, empty entries, parent repo)', async () => {
    const addedCalls: Array<Record<string, unknown>> = []
    const updatedCalls: Array<Record<string, unknown>> = []
    let vaultsFetchCount = 0
    const vaultsList = [
      {
        id: 'default',
        label: 'Default Vault',
        nodeId: 'local',
        path: '/vaults/default',
        isDefault: true,
        exists: true,
        online: true,
        autoCommit: true,
      },
      {
        id: 'ext-own',
        label: 'Own Repo',
        nodeId: 'local',
        path: '/vaults/own',
        isDefault: false,
        exists: true,
        online: true,
        autoCommit: false,
      },
      {
        id: 'ext-parent',
        label: 'Parent Repo',
        nodeId: 'local',
        path: '/repo/notes',
        isDefault: false,
        exists: true,
        online: true,
        autoCommit: false,
      },
    ]
    let historyScenario: 'own-off-empty' | 'parent-off' | 'parent-on' = 'own-off-empty'
    setBuiltinClientStub({ docs: { meta: { rev: 0 }, sources: { vaults: vaultsList.slice(1) } }, conversations: [] })

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        onAction: (actionId, input) => {
          const vault = String(input['vault'] ?? 'default')
          if (actionId === 'vaults') {
            vaultsFetchCount += 1
            return { vaults: structuredClone(vaultsList) }
          }
          if (actionId === 'index') {
            return {
              vaultDir: vault === 'ext-own' ? '/vaults/own' : vault === 'ext-parent' ? '/repo/notes' : '/vaults/default',
              notes: [{
                path: 'doc.md',
                title: 'Vault Note',
                excerpt: 'Body',
                tags: [],
                modifiedAt: Date.now(),
                size: 20,
                folder: '',
              }],
              tree: [{ name: 'doc.md', path: 'doc.md', kind: 'file', title: 'Vault Note', modifiedAt: Date.now() }],
              tags: [],
            }
          }
          if (actionId === 'read') {
            return {
              vault,
              ...makeNoteFixture('doc.md', 'Vault Note', '---\ntitle: "Vault Note"\n---\n\nBody.\n', {
                size: 36,
                sha256: 'sha-doc-1',
              }),
              tags: [],
            }
          }
          if (actionId === 'add_vault') {
            addedCalls.push(structuredClone(input))
            const created = {
              id: 'linked-new',
              label: String(input['label'] ?? 'Linked New'),
              nodeId: 'local',
              path: String(input['path']),
              isDefault: false,
              exists: true,
              online: true,
              autoCommit: input['autoCommit'] === true,
            }
            vaultsList.push(created)
            return structuredClone(created)
          }
          if (actionId === 'update_vault') {
            updatedCalls.push(structuredClone(input))
            const target = vaultsList.find((v) => v.id === input['id'])!
            if (typeof input['label'] === 'string') target.label = input['label']
            if (typeof input['autoCommit'] === 'boolean') target.autoCommit = input['autoCommit']
            return structuredClone(target)
          }
          if (actionId === 'history') {
            const own = vaultsList.find((v) => v.id === 'ext-own')!
            return {
              gitAvailable: true,
              canInitGit: false,
              autoCommit: historyScenario === 'own-off-empty' ? own.autoCommit : historyScenario === 'parent-on',
              isOwnRepo: historyScenario === 'own-off-empty',
              entries: [],
            }
          }
          return {}
        },
      },
      { vault: 'ext-own', path: 'doc.md' },
      async ({ stageHost, sidebarSlot, harness }) => {
        await settle()
        await openSwitcherAndPick(sidebarSlot!, 'Manage vaults')

        const manageSwitches = [...stageHost.querySelectorAll('button[role="switch"]')] as HTMLButtonElement[]
        assert.equal(manageSwitches.length, 2)
        assert.equal(manageSwitches[0]!.getAttribute('aria-checked'), 'false')
        assert.ok((stageHost.textContent ?? '').includes('Requires this folder to be its own Git repository'))

        await clickAndSettle(manageSwitches[0])
        assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: true })
        assert.ok(harness.logs.notices.at(-1)?.message.includes('Enabled auto-commit'))

        await clickAndSettle(stageHost.querySelectorAll('button[role="switch"]')[0])
        assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: false })

        await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
        const linkSwitch = stageHost.querySelector('button[role="switch"]') as HTMLButtonElement
        assert.equal(linkSwitch.getAttribute('aria-checked'), 'false')
        await actType(
          stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement,
          '/vaults/new-auto',
        )
        await clickAndSettle(linkSwitch)
        await clickAndSettle(buttonByText(stageHost, 'Link Folder'))
        assert.equal(addedCalls.length, 1)
        assert.equal(addedCalls[0]!['autoCommit'], true)

        await openSwitcherAndPick(sidebarSlot!, 'Own Repo')
        await clickAndSettle(findCardMain(stageHost, 'Vault Note'))

        const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
        await openDropdownMenu(tabMenuTrigger)
        await clickMenuItemByText(document.body, 'Version History')
        await settle()
        assert.ok((stageHost.textContent ?? '').includes('Auto-commit is off for this vault'))
        const fetchesBeforeEnable = vaultsFetchCount
        await clickAndSettle(buttonByText(stageHost, 'Enable auto-commit'))
        assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: true })
        assert.ok(vaultsFetchCount > fetchesBeforeEnable)
        assert.equal((stageHost.textContent ?? '').includes('Auto-commit is off for this vault'), false)

        await actClick(stageHost.querySelector('button[aria-label="Close"]'))
        historyScenario = 'parent-off'
        await openDropdownMenu(tabMenuTrigger)
        await clickMenuItemByText(document.body, 'Version History')
        await settle()
        assert.ok((stageHost.textContent ?? '').includes('inside a parent Git repository'))
        assert.equal(
          [...stageHost.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Enable auto-commit')),
          false,
        )
      },
    )
  })
})
