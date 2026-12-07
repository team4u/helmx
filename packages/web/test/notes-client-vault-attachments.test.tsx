/**
 * `builtin:notes` client DOM tests — New Note flows, edit-mode attachment Undo/orphan cleanup, Multi-Vault UI, and Phase 2 Knowledge Hub.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, beforeEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { setBuiltinClientStub } from './helpers/builtin-clients.js'
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import {
  CAPTURED_IDEA_ISO,
  EMOJI_RE,
  MODIFIED_BOOK_MS,
  MODIFIED_IDEA_MS,
  MODIFIED_LINKED_MS,
  MODIFIED_OVERVIEW_MS,
  SAMPLE_INDEX,
  SAMPLE_NOTES,
  TIMEOUT,
  buttonByText,
  createDeferred,
  createDomWysiwygLoader,
  createHarness,
  e,
  formatExpectedLocalMinute,
  formatExpectedShortDate,
  getNotesComponents,
  loadNotesComponents,
  makeNotesConv,
  noteLineMeta,
  setInputValue,
  setTextareaValue,
  openDropdownMenu,
  clickMenuItemByText,
  waitForProseMirror,
  switchEditorMode,
} from './helpers/notes-client-harness.js'

describe('notes-client-vault-attachments', () => {
  let resetNotesCacheForTests: () => void = () => {}

  before(async () => {
    await loadNotesComponents()
    const cacheMod = await importBuiltinClientModule('builtin:notes', 'notes-cache.ts')
    resetNotesCacheForTests = cacheMod['resetNotesCacheForTests'] as () => void
  }, { timeout: 60_000 })

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    resetNotesCacheForTests()
  }, { timeout: 60_000 })

  test('New Note entries: Topbar CTA (honors folder filter), empty Vault/Folder CTAs, and ?create=1 StrictMode-safe deep link', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let seq = 0
    const createdPayloads: Array<Record<string, unknown>> = []
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {}

    const makeEmptyHarness = (strictMode = false) =>
      createHarness({
        locale: 'en',
        hostedSidebar: true,
        strictMode,
        autoSaveDelayMs: 60_000,
        onAction: (actionId, input) => {
          if (actionId === 'index') {
            return {
              vaultDir: '/tmp-vault/notes',
              notes: [],
              tree: [],
              tags: [],
            }
          }
          if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
          if (actionId === 'create') {
            seq += 1
            createdPayloads.push(input)
            const dir = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
            const newPath = `${dir}/note-${seq}.md`
            const content = '---\ntitle: ""\n---\n\n'
            const doc = {
              path: newPath,
              title: `note-${seq}`,
              content,
              ...noteLineMeta(content),
              tags: [],
              modifiedAt: MODIFIED_OVERVIEW_MS + seq * 1000,
              size: content.length,
              sha256: `sha-new-${seq}`,
            }
            noteStore[newPath] = doc
            return structuredClone(doc)
          }
          return {}
        },
      })

    // 1. Empty vault shows New Note primary CTA alongside Assistant CTA
    const emptyMounted = await makeEmptyHarness(false).mount({})
    try {
      const { stageHost } = emptyMounted
      const emptyBtns = [...stageHost.querySelectorAll('.empty-state button')]
      assert.ok(emptyBtns.some((b) => (b.textContent ?? '').includes('New Note')))
      assert.ok(emptyBtns.some((b) => (b.textContent ?? '').includes('Assistant')))

      await act(async () => {
        ;(emptyBtns.find((b) => (b.textContent ?? '').includes('New Note')) as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(seq, 1)
      assert.deepEqual(createdPayloads[0], {})
      assert.equal(emptyMounted.getParams()['path'], 'inbox/2026-12/note-1.md')
    } finally {
      emptyMounted.unmount()
    }

    // 2. Active folder filter passes `folder` to `create` from Topbar New Note button
    const folderHarness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') {
          const base = structuredClone(SAMPLE_INDEX)
          for (const [p, doc] of Object.entries(noteStore)) {
            if (!base.notes.some((n) => n.path === p)) {
              base.notes.unshift({
                path: p,
                title: doc.title,
                excerpt: '',
                tags: doc.tags,
                modifiedAt: doc.modifiedAt,
                size: doc.size,
                folder: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '',
              })
            }
          }
          return base
        }
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'create') {
          seq += 1
          createdPayloads.push(input)
          const dir = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
          const newPath = `${dir}/note-${seq}.md`
          const content = '---\ntitle: ""\n---\n\n'
          const doc = {
            path: newPath,
            title: `note-${seq}`,
            content,
            ...noteLineMeta(content),
            tags: [],
            modifiedAt: MODIFIED_OVERVIEW_MS + seq * 1000,
            size: content.length,
            sha256: `sha-new-${seq}`,
          }
          noteStore[newPath] = doc
          return structuredClone(doc)
        }
        return {}
      },
    })
    const folderMounted = await folderHarness.mount({ folder: 'projects' })
    try {
      const { stageHost } = folderMounted
      await act(async () => {
        buttonByText(stageHost, 'New Note').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(seq, 2)
      assert.deepEqual(createdPayloads[1], { folder: 'projects' })
      assert.equal(folderMounted.getParams()['path'], 'projects/note-2.md')
    } finally {
      folderMounted.unmount()
    }

    // 3. `?create=1` deep link under React StrictMode creates strictly once and clears `create` param
    const strictMounted = await makeEmptyHarness(true).mount({ create: '1', folder: 'topics/notes' })
    try {
      await waitForCondition(() => seq === 3)
      await flushMacrotask()
      await act(async () => {})
      assert.equal(seq, 3, 'StrictMode double-effect must NOT create duplicate notes for ?create=1')
      assert.deepEqual(createdPayloads[2], { folder: 'topics/notes' })
      assert.equal(strictMounted.getParams()['create'], undefined)
      assert.equal(strictMounted.getParams()['path'], 'topics/notes/note-3.md')
    } finally {
      strictMounted.unmount()
    }
  })

  test('Edit-mode attachment removal supports Undo across auto-save, cleans orphans only on Done (protecting shared & open-draft refs), reclaims removed session uploads, and cascade-deletes via ConfirmDialog precheck', TIMEOUT, async () => {
    const noteAPath = 'topics/guide-a.md'
    const noteBPath = 'topics/draft-b.md'
    const noteCPath = 'topics/note-c.md'
    const soloAsset = 'assets/2026-12/solo.png'
    const sharedSavedAsset = 'assets/2026-12/shared-saved.png'
    const sharedDraftAsset = 'assets/2026-12/shared-draft.png'

    const guideAContent =
      `# Guide A\n\n` +
      `![Solo](../${soloAsset})\n\n` +
      `![SharedSaved](../${sharedSavedAsset})\n\n` +
      `![SharedDraft](../${sharedDraftAsset})`
    const draftBContent = '# Draft B\n\nInitial text.'
    const noteCContent = `# Note C\n\n![Solo](../${soloAsset})`

    const notesDb: Record<
      string,
      {
        path: string
        title: string
        content: string
        totalLines: number
        startLine: number
        endLine: number
        hasMore: boolean
        tags: string[]
        modifiedAt: number
        size: number
        sha256: string
      }
    > = {
      [noteAPath]: {
        path: noteAPath,
        title: 'Guide A',
        content: guideAContent,
        ...noteLineMeta(guideAContent),
        tags: [],
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: 160,
        sha256: 'sha-guide-a-1',
      },
      [noteBPath]: {
        path: noteBPath,
        title: 'Draft B',
        content: draftBContent,
        ...noteLineMeta(draftBContent),
        tags: [],
        modifiedAt: MODIFIED_LINKED_MS,
        size: 64,
        sha256: 'sha-draft-b-1',
      },
      [noteCPath]: {
        path: noteCPath,
        title: 'Note C',
        content: noteCContent,
        ...noteLineMeta(noteCContent),
        tags: [],
        modifiedAt: MODIFIED_LINKED_MS - 1000,
        size: 64,
        sha256: 'sha-note-c-1',
      },
    }

    const customIndex = {
      vaultDir: '/tmp-vault/notes',
      notes: Object.values(notesDb).map((n) => ({
        path: n.path,
        title: n.title,
        excerpt: 'Text',
        tags: n.tags,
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
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      isSplit: false,
      hostedSidebar: true,
      autoSaveDelayMs: 60,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(customIndex)
        if (actionId === 'read') return structuredClone(notesDb[String(input['path'] ?? '')])
        if (actionId === 'save') {
          saveCalls.push(structuredClone(input))
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          const nextSha = `sha-${p}-${++saveSeq}`
          if (notesDb[p] !== undefined) {
            notesDb[p] = {
              ...notesDb[p],
              content,
              ...noteLineMeta(content),
              sha256: nextSha,
            }
          }
          return { path: p, content, sha256: nextSha, modifiedAt: Date.now(), size: content.length }
        }
        if (actionId === 'delete_asset') {
          const assetPath = String(input['path'] ?? '')
          const force = input['force'] === true
          deletedAssetCalls.push({ path: assetPath, ...(force ? { force } : {}) })
          if (!force && assetPath === sharedSavedAsset) {
            throw new Error(`Asset '${assetPath}' is still referenced`)
          }
          return { path: assetPath, deleted: true }
        }
        if (actionId === 'list_assets') {
          if (listAssetsDeferred !== null) {
            return await listAssetsDeferred
          }
          if (String(input['notePath'] ?? '') === noteCPath) {
            return {
              vaultDir: '/tmp-vault/notes',
              referenceScanComplete: true,
              assets: [
                {
                  path: soloAsset,
                  name: 'solo.png',
                  mime: 'image/png',
                  inlineSafe: true,
                  size: 10,
                  modifiedAt: 1,
                  existsOnDisk: true,
                  referencedBy: [noteCPath],
                },
              ],
            }
          }
          return {
            vaultDir: '/tmp-vault/notes',
            referenceScanComplete: true,
            assets: [
              {
                path: soloAsset,
                name: 'solo.png',
                mime: 'image/png',
                inlineSafe: true,
                size: 10,
                modifiedAt: 1,
                existsOnDisk: true,
                referencedBy: [noteAPath],
              },
              {
                path: sharedSavedAsset,
                name: 'shared-saved.png',
                mime: 'image/png',
                inlineSafe: true,
                size: 10,
                modifiedAt: 1,
                existsOnDisk: true,
                referencedBy: [noteAPath, 'topics/other-saved.md'],
              },
            ],
          }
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
          const url = new URL(routePath, 'http://localhost')
          const name = url.searchParams.get('name') ?? `up-${uploadSeq}.png`
          const storedPath = `assets/2026-12/20261204-09000${uploadSeq}-${name}`
          return new Response(
            JSON.stringify({
              path: storedPath,
              name: `${storedPath.split('/').at(-1)}`,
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
    })

    const mounted = await harness.mount({ path: noteAPath })
    try {
      const { stageHost } = mounted
      const activeSurface = (): HTMLElement => {
        const surface = [...stageHost.querySelectorAll('.notes-reader-surface')].find(
          (el) => (el as HTMLElement).style.display !== 'none',
        ) as HTMLElement | undefined
        assert.ok(surface !== undefined, 'expected a visible .notes-reader-surface')
        return surface
      }
      await flushMacrotask()
      await act(async () => {})

      // Open Tab B in edit mode with an unsaved draft referencing `sharedDraftAsset`
      await act(async () => {
        const listToggleBtn = stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement
        assert.ok(listToggleBtn !== null)
        listToggleBtn.click()
      })
      const cardB = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Draft B'),
      ) as HTMLButtonElement
      await act(async () => {
        cardB.click()
      })
      await flushMacrotask()
      await act(async () => {})
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(activeSurface())
      await switchEditorMode(activeSurface(), 'Source')
      const taB = activeSurface().querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(taB, `# Draft B\n\n![InDraft](../${sharedDraftAsset})`)
      })

      // Switch back to Tab A and enter Edit mode
      const tabA = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Guide A'),
      ) as HTMLButtonElement
      await act(async () => {
        tabA.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(activeSurface())

      // 1. Edit-mode attachment strip renders 3 attachments with Remove buttons
      const editStrip = activeSurface().querySelector('.notes-wysiwyg-attachments')
      assert.ok(editStrip !== null, 'edit mode renders .notes-wysiwyg-attachments strip')
      assert.equal(editStrip.querySelectorAll('.notes-attachment-item').length, 3)

      // 2. Upload a temp image in this edit session, remove an existing attachment, then Undo restores it without disk delete
      const fileInput = activeSurface().querySelector('input.helmx-md-file-input') as HTMLInputElement
      const tempUpload = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'temp-up.png', { type: 'image/png' })
      Object.defineProperty(fileInput, 'files', { value: [tempUpload], configurable: true })
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length, 4)

      const removeSoloBtn = activeSurface().querySelector('button[aria-label="Remove attachment solo.png"]') as HTMLButtonElement
      await act(async () => {
        removeSoloBtn.click()
      })
      assert.equal(
        activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length,
        3,
        'removing solo.png drops it from edit strip',
      )
      await waitForCondition(() => saveCalls.some((c) => c['path'] === noteAPath))
      assert.equal(
        deletedAssetCalls.length,
        0,
        'removing and auto-saving in edit mode must NEVER delete attachments from disk',
      )

      // Toolbar Undo brings solo.png back cleanly even after background auto-save
      const undoBtn = activeSurface().querySelector('button[aria-label="Undo"]') as HTMLButtonElement
      assert.ok(undoBtn !== null)
      await act(async () => {
        undoBtn.click()
      })
      assert.equal(
        activeSurface().querySelectorAll('.notes-wysiwyg-attachments .notes-attachment-item').length,
        4,
        'Undo restores solo.png to edit strip',
      )

      // 3. Remove session upload `temp-up.png` and finish with Done: reclaims ONLY `temp-up.png`, leaving solo.png untouched
      const removeTempBtn = activeSurface().querySelector('button[aria-label*="temp-up.png"]') as HTMLButtonElement
      assert.ok(removeTempBtn !== null)
      await act(async () => {
        removeTempBtn.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await waitForCondition(
        () => activeSurface().querySelector('h1.notes-doc-title') !== null && deletedAssetCalls.length === 1,
      )
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(deletedAssetCalls, [{ path: 'assets/2026-12/20261204-090001-temp-up.png' }])
      deletedAssetCalls.length = 0
      revokedUrls.length = 0

      // 4. Re-enter Edit mode: remove solo.png, shared-saved.png, and shared-draft.png, then Done
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(activeSurface())
      for (const name of ['solo.png', 'shared-saved.png', 'shared-draft.png']) {
        const btn = activeSurface().querySelector(`button[aria-label="Remove attachment ${name}"]`) as HTMLButtonElement
        await act(async () => {
          btn.click()
        })
      }
      assert.ok(activeSurface().querySelector('.notes-wysiwyg-attachments') === null)

      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await waitForCondition(() => activeSurface().querySelector('h1.notes-doc-title') !== null)
      await flushMacrotask()
      await act(async () => {})

      const noteASaves = saveCalls.filter((c) => c['path'] === noteAPath)
      assert.ok(noteASaves.length >= 1)
      // Must NEVER add pruneRemovedAssets onto `save` payload
      assert.equal(
        noteASaves.every((c) => !('pruneRemovedAssets' in c)),
        true,
      )
      // `shared-draft.png` is skipped upfront because Tab B holds it in an open editing draft!
      // `solo.png` & `shared-saved.png` attempt non-forced `delete_asset`; backend retains `shared-saved.png` via 409!
      assert.deepEqual(
        deletedAssetCalls.map((c) => c.path),
        [soloAsset, sharedSavedAsset],
      )
      assert.equal(deletedAssetCalls.every((c) => c.force === undefined), true)
      assert.ok(revokedUrls.length >= 1, 'deleting solo.png evicts its blob URL from VaultAssetBlobCache')
      assert.ok(harness.logs.notices.some((n) => n.message.includes('removed 1 unused attachment')))

      // 5. Delete Note confirmation dialog: gates while inspect loads, defaults Checkbox to checked, allows opt-out & cascade
      // Prepare note with refs for delete inspection
      const updatedGuideA = `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})`
      notesDb[noteAPath] = {
        ...notesDb[noteAPath]!,
        content: updatedGuideA,
        ...noteLineMeta(updatedGuideA),
      }
      // Reload via unified TabStrip menu so session reflects updated note body
      const tabMenu = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
      await openDropdownMenu(tabMenu)
      await clickMenuItemByText(document.body, 'Reload from disk')
      await flushMacrotask()
      await act(async () => {})

      listAssetsDeferred = new Promise((resolve) => {
        resolveListAssets = resolve
      })
      await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
      await clickMenuItemByText(document.body, 'Delete')
      await act(async () => {})

      // While pre-check is pending, confirm Delete button is disabled (`aria-busy="true"`)
      assert.ok((stageHost.textContent ?? '').includes('Checking attachment references'))
      const busyConfirmBtn = stageHost.querySelector('button.btn-danger') as HTMLButtonElement
      assert.ok(busyConfirmBtn !== null)
      assert.equal(busyConfirmBtn.disabled, true)

      resolveListAssets({
        vaultDir: '/tmp-vault/notes',
        referenceScanComplete: true,
        assets: [
          {
            path: soloAsset,
            name: 'solo.png',
            mime: 'image/png',
            inlineSafe: true,
            size: 10,
            modifiedAt: 1,
            existsOnDisk: true,
            referencedBy: [noteAPath],
          },
          {
            path: sharedSavedAsset,
            name: 'shared-saved.png',
            mime: 'image/png',
            inlineSafe: true,
            size: 10,
            modifiedAt: 1,
            existsOnDisk: true,
            referencedBy: [noteAPath, 'topics/other-saved.md'],
          },
        ],
      })
      listAssetsDeferred = null
      await flushMacrotask()
      await act(async () => {})

      assert.ok((stageHost.textContent ?? '').includes('Also delete 1 orphan attachment(s) referenced only by this note'))
      assert.ok((stageHost.textContent ?? '').includes('solo.png'))
      assert.ok((stageHost.textContent ?? '').includes('1 other attachment(s) are still referenced elsewhere'))

      const orphanCheckbox = stageHost.querySelector('button[role="checkbox"]') as HTMLButtonElement
      assert.ok(orphanCheckbox !== null)
      assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'true', 'cascade orphan checkbox defaults to checked')

      // Uncheck -> confirm sends without deleteOrphanAssets
      await act(async () => {
        orphanCheckbox.click()
      })
      assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'false')
      await act(async () => {
        orphanCheckbox.click()
      })
      assert.equal(orphanCheckbox.getAttribute('aria-checked'), 'true')

      const finalConfirmBtn = stageHost.querySelector('button.btn-danger') as HTMLButtonElement
      assert.equal(finalConfirmBtn.disabled, false)
      await act(async () => {
        finalConfirmBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.deepEqual(deleteNoteCalls, [
        {
          path: noteAPath,
          deleteOrphanAssets: true,
          excludeAssets: [sharedDraftAsset],
        },
      ])

      // 6. Verify unchecking the orphan checkbox sends `delete` without `deleteOrphanAssets: true`
      const listToggleBtn2 = stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement
      await act(async () => {
        listToggleBtn2.click()
      })
      const cardC = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Note C'),
      ) as HTMLButtonElement
      await act(async () => {
        cardC.click()
      })
      await flushMacrotask()
      await act(async () => {})
      await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
      await clickMenuItemByText(document.body, 'Delete')
      await flushMacrotask()
      await act(async () => {})
      const optOutCheckbox = stageHost.querySelector('button[role="checkbox"]') as HTMLButtonElement
      await act(async () => {
        optOutCheckbox.click()
      })
      assert.equal(optOutCheckbox.getAttribute('aria-checked'), 'false')
      await act(async () => {
        ;(stageHost.querySelector('button.btn-danger') as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(deleteNoteCalls[1], { path: noteCPath })
    } finally {
      mounted.unmount()
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  test('Multi-Vault UI: Vault Switcher, persisted active vault & ?vault= sync, dirty flush before switch, README.md session isolation, Link Folder & Manage Vaults drawers, and external Ask AI reference', TIMEOUT, async () => {
    const vaultsList = [
      { id: 'default', label: 'Default Vault', path: '/vaults/default', isDefault: true, exists: true },
      { id: 'work', label: 'Work Docs', path: '/vaults/work', isDefault: false, exists: true },
    ]
    const defaultReadmeContent = '---\ntitle: "Default Readme"\n---\n\nDefault body.'
    const defaultReadme = {
      path: 'README.md',
      title: 'Default Readme',
      content: defaultReadmeContent,
      ...noteLineMeta(defaultReadmeContent),
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 64,
      sha256: 'sha-default-readme',
    }
    const workReadmeContent = '---\ntitle: "Work Readme"\n---\n\nWork body.'
    const workReadme = {
      path: 'README.md',
      title: 'Work Readme',
      content: workReadmeContent,
      ...noteLineMeta(workReadmeContent),
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
      size: 60,
      sha256: 'sha-work-readme',
    }
    const savedCalls: Array<Record<string, unknown>> = []
    const addedCalls: Array<Record<string, unknown>> = []
    const updatedCalls: Array<Record<string, unknown>> = []
    const removedCalls: Array<Record<string, unknown>> = []

    setBuiltinClientStub({ docs: { meta: { rev: 0 }, sources: { vaults: [vaultsList[1]] } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        const vault = String(input['vault'] ?? 'default')
        if (actionId === 'vaults') return { vaults: structuredClone(vaultsList) }
        if (actionId === 'index') {
          if (vault === 'work') {
            return {
              vaultDir: '/vaults/work',
              notes: [{ path: 'README.md', title: 'Work Readme', excerpt: 'Work body.', tags: [], modifiedAt: workReadme.modifiedAt, size: 60, folder: '' }],
              tree: [{ name: 'README.md', path: 'README.md', kind: 'file', title: 'Work Readme', modifiedAt: workReadme.modifiedAt }],
              tags: [],
            }
          }
          if (vault === 'personal') {
            return { vaultDir: '/vaults/personal', notes: [], tree: [], tags: [] }
          }
          return {
            vaultDir: '/vaults/default',
            notes: [{ path: 'README.md', title: 'Default Readme', excerpt: 'Default body.', tags: [], modifiedAt: defaultReadme.modifiedAt, size: 64, folder: '' }],
            tree: [{ name: 'README.md', path: 'README.md', kind: 'file', title: 'Default Readme', modifiedAt: defaultReadme.modifiedAt }],
            tags: [],
          }
        }
        if (actionId === 'read') {
          return structuredClone(vault === 'work' ? workReadme : defaultReadme)
        }
        if (actionId === 'save') {
          savedCalls.push(structuredClone(input))
          const nextContent = String(input['content'] ?? '')
          if (vault === 'work') {
            workReadme.content = nextContent
            workReadme.sha256 = 'sha-work-readme-2'
            return { path: 'README.md', content: nextContent, sha256: workReadme.sha256, modifiedAt: Date.now(), size: nextContent.length }
          }
          defaultReadme.content = nextContent
          defaultReadme.sha256 = 'sha-default-readme-2'
          return { path: 'README.md', content: nextContent, sha256: defaultReadme.sha256, modifiedAt: Date.now(), size: nextContent.length }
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
          if (typeof input['label'] === 'string') {
            target.label = input['label']
          }
          if (typeof input['autoCommit'] === 'boolean') {
            ;(target as { autoCommit?: boolean }).autoCommit = input['autoCommit']
          }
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
    })

    const mounted = await harness.mount({ path: 'README.md' })
    try {
      const { stageHost, sidebarSlot, getParams } = mounted
      assert.ok(sidebarSlot !== null)
      assert.ok((stageHost.textContent ?? '').includes('Default body.'))
      assert.equal(EMOJI_RE.test(sidebarSlot.textContent ?? ''), false, 'Vault Switcher must contain zero Emoji')

      // Enter Edit mode on default vault README.md and make it dirty
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      assert.ok(pm !== null)
      const titleInput = stageHost.querySelector('input.notes-title-input, input[aria-label]') as HTMLInputElement | null
      assert.ok(titleInput !== null)
      const valSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      await act(async () => {
        valSetter?.call(titleInput, 'Default Readme Updated')
        titleInput.dispatchEvent(new Event('input', { bubbles: true }))
      })

      // Open Vault Switcher at top of NotesSidebar & switch to 'Work Docs' -> flushes dirty tab & updates ?vault=work
      const switcherBtn = sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement | null
      assert.ok(switcherBtn !== null, 'Vault Switcher trigger must render in NotesSidebar')
      await act(async () => {
        switcherBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const workItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Work Docs'),
      ) as HTMLButtonElement | undefined
      assert.ok(workItem !== undefined, 'Work Docs option must appear in Vault Switcher popover')
      await act(async () => {
        workItem.click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.equal(savedCalls.length, 1, 'switching vault must flush dirty active editor tab first')
      assert.equal(savedCalls[0]!['vault'], undefined, 'flushed save targets default vault')
      assert.equal(getParams()['vault'], 'work')

      // Open same-named README.md in 'work' vault -> zero collision with default vault README.md
      const workCard = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Work Readme'),
      ) as HTMLButtonElement | undefined
      assert.ok(workCard !== undefined)
      await act(async () => {
        workCard.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Work body.'))

      // Ask AI from external vault via unified TabStrip `...` menu passes canonical `work:README.md` reference + deep link
      const tabMenuBtn = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
      await openDropdownMenu(tabMenuBtn)
      await clickMenuItemByText(document.body, 'Ask AI')
      // A closing Radix menu hands focus back to its trigger once its teardown lands; opening another
      // overlay before that lets the focus return dismiss it (focus-outside), so wait for the handoff.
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

      // Open Link Local Folder drawer via switcher menu and add '/vaults/personal'
      await act(async () => {
        ;(sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      const linkItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Link folder'),
      ) as HTMLButtonElement | undefined
      assert.ok(linkItem !== undefined)
      await act(async () => {
        linkItem.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const pathInput = stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement | null
      const nameInput = stageHost.querySelector('input[placeholder="Defaults to folder name"]') as HTMLInputElement | null
      assert.ok(pathInput !== null && nameInput !== null)
      await act(async () => {
        valSetter?.call(pathInput, '/vaults/personal')
        pathInput.dispatchEvent(new Event('input', { bubbles: true }))
        valSetter?.call(nameInput, 'Personal KB')
        nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        buttonByText(stageHost, 'Link Folder').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(addedCalls, [{ path: '/vaults/personal', label: 'Personal KB' }])
      assert.equal(getParams()['vault'], 'personal')

      // Open Manage Vaults drawer, rename 'Personal KB' -> 'My KB', then unlink via ConfirmDialog danger
      await act(async () => {
        ;(sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      const manageItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Manage vaults'),
      ) as HTMLButtonElement | undefined
      assert.ok(manageItem !== undefined)
      await act(async () => {
        manageItem.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const renameBtns = [...stageHost.querySelectorAll('button[aria-label="Rename"]')] as HTMLButtonElement[]
      assert.equal(renameBtns.length, 2, 'only external vaults show Rename button')
      await act(async () => {
        renameBtns[1]!.click()
      })
      const renameInput = stageHost.querySelector('input[aria-label="Vault display name"]') as HTMLInputElement | null
      assert.ok(renameInput !== null)
      await act(async () => {
        valSetter?.call(renameInput, 'My KB')
        renameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        buttonByText(stageHost, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(updatedCalls, [{ id: 'personal', label: 'My KB' }])

      const unlinkBtns = [...stageHost.querySelectorAll('button[aria-label="Unlink"]')] as HTMLButtonElement[]
      await act(async () => {
        unlinkBtns[1]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('NOT be deleted'))
      const confirmUnlinkBtn = buttonByText(stageHost, 'Unlink')
      await act(async () => {
        confirmUnlinkBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(removedCalls, [{ id: 'personal' }])
      assert.equal(getParams()['vault'], undefined, 'unlinking active vault falls back cleanly to default')
    } finally {
      mounted.unmount()
    }
  })

  test('Phase 2 Knowledge Hub UI wiring: client.tsx exports, sourceConversation chip, Outline popover, Backlinks, History CAS restore, and double-click prose edit', { timeout: 60_000 }, async () => {
    const clientMod = await importBuiltinClientModule('builtin:notes', 'client.tsx')
    assert.equal(typeof clientMod['NotesLibraryScreen'], 'function', 'client.tsx must export NotesLibraryScreen')
    assert.equal(typeof clientMod['ComposerCaptureMenuItem'], 'function', 'client.tsx must export ComposerCaptureMenuItem')

    const noteContent = [
      '---',
      'title: "Architecture Spec"',
      'tags: ["arch"]',
      'source: "helmx://conversation/42"',
      '---',
      '',
      '## Overview',
      '',
      'Core architecture paragraph for reading and editing.',
      '',
      '## Details',
      '',
      'Detailed design notes.',
    ].join('\n')

    const saveCalls: Array<Record<string, unknown>> = []
    const harness = createHarness({
      onAction(actionId, input) {
        if (actionId === 'vaults') {
          return {
            vaults: [
              { id: 'default', label: 'Default Vault', path: '/vaults/default', isDefault: true, exists: true },
            ],
          }
        }
        if (actionId === 'index') {
          return {
            vaultDir: '/vaults/default',
            notes: [
              {
                path: 'topics/overview.md',
                title: 'Architecture Spec',
                excerpt: 'Core architecture paragraph.',
                tags: ['arch'],
                modifiedAt: 1_710_000_000_000,
                size: noteContent.length,
                folder: 'topics',
              },
              {
                path: 'topics/linked.md',
                title: 'Linked Reference',
                excerpt: 'Mentions Architecture Spec.',
                tags: [],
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
                  { name: 'overview.md', path: 'topics/overview.md', kind: 'file', title: 'Architecture Spec', modifiedAt: 1_710_000_000_000 },
                  { name: 'linked.md', path: 'topics/linked.md', kind: 'file', title: 'Linked Reference', modifiedAt: 1_709_000_000_000 },
                ],
              },
            ],
            tags: [{ tag: 'arch', count: 1 }],
          }
        }
        if (actionId === 'read' && input['path'] === 'topics/overview.md') {
          return {
            path: 'topics/overview.md',
            title: 'Architecture Spec',
            content: noteContent,
            ...noteLineMeta(noteContent),
            tags: ['arch'],
            modifiedAt: 1_710_000_000_000,
            size: noteContent.length,
            sha256: 'sha-current-v2',
            sourceConversation: { conversationId: 42 },
            backlinks: [
              {
                vault: 'default',
                path: 'topics/linked.md',
                title: 'Linked Reference',
                excerpt: 'Mentions Architecture Spec.',
              },
            ],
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
            content: '---\ntitle: "Architecture Spec"\n---\n\nOld historical version.\n',
          }
        }
        if (actionId === 'save') {
          saveCalls.push(structuredClone(input))
          return {
            path: String(input['path'] ?? ''),
            content: String(input['content'] ?? ''),
            sha256: 'sha-restored-v3',
            modifiedAt: Date.now(),
            size: String(input['content'] ?? '').length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    const { stageHost } = mounted
    try {
      await flushMacrotask()
      await act(async () => {})

      // 1) Clickable sourceConversation chip opens conversation:42 in split screen
      const sourceChip = stageHost.querySelector('.notes-source-conv-chip') as HTMLButtonElement | null
      assert.ok(sourceChip !== null, 'sourceConversation chip must render in reading metadata line')
      assert.ok((sourceChip.textContent ?? '').includes('#42'))
      await act(async () => {
        sourceChip.click()
      })
      assert.equal(harness.logs.splitScreens.at(-1), 'conversation:42')

      // 2) Compact Outline Popover button renders inside sticky TabStrip trailing (>= 2 headings), NOT inside paper header
      assert.ok(stageHost.querySelector('.notes-doc-header-controls') === null, 'paper header must not render controls')
      assert.ok(
        stageHost.querySelector('.notes-reader-body [data-notes-outline-trigger="true"]') === null,
        'Outline trigger must stay outside scrolling .notes-reader-body',
      )
      const outlineBtn = stageHost.querySelector(
        '.notes-tabstrip .helmx-tab-strip-trailing [data-notes-outline-trigger="true"]',
      ) as HTMLButtonElement | null
      assert.ok(outlineBtn !== null, 'Outline Popover trigger button must render in TabStrip trailing for >= 2 headings')
      assert.ok(outlineBtn.querySelector('.notes-outline-count') !== null, 'Outline badge must carry .notes-outline-count class')

      // 3) Backlinks section renders at bottom of reading view and opens linked note
      const backlinksSection = stageHost.querySelector('.notes-backlinks-section')
      assert.ok(backlinksSection !== null, 'NoteBacklinksSection must render when backlinks exist')
      assert.ok((backlinksSection.textContent ?? '').includes('Mentioned by (1)'))
      assert.ok((backlinksSection.textContent ?? '').includes('Linked Reference'))

      // 4) Unified TabStrip `...` menu contains Version History -> opens NoteHistoryDrawer -> CAS restore via save
      const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
      assert.ok(tabMenuTrigger !== null)
      await openDropdownMenu(tabMenuTrigger)
      await clickMenuItemByText(document.body, 'Version History')
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Initial architecture spec'))

      const restoreBtn = buttonByText(stageHost, 'Restore this version')
      await act(async () => {
        restoreBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const confirmRestoreBtn = buttonByText(stageHost, 'Restore version')
      await act(async () => {
        confirmRestoreBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(saveCalls.length, 1, 'History restore must call save action')
      assert.equal(saveCalls[0]!['expectedSha256'], 'sha-current-v2', 'History restore must send expectedSha256 CAS lock')

      // Close history drawer before testing double-click prose-to-edit
      const closeDrawerBtn = stageHost.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null
      if (closeDrawerBtn !== null) {
        await act(async () => {
          closeDrawerBtn.click()
        })
      }

      // 5) Touch/pen double-clicking prose paragraph does NOT enter edit mode; mouse double-clicking does
      const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement | null
      assert.ok(mdBody !== null, 'reading view must render markdown body')
      const prosePara = document.createElement('p')
      prosePara.textContent = 'Core architecture paragraph for reading and editing.'
      mdBody.appendChild(prosePara)
      const firePointerDown = (pointerType: 'touch' | 'pen' | 'mouse'): void => {
        const evt = new Event('pointerdown', { bubbles: true })
        Object.defineProperty(evt, 'pointerType', { value: pointerType })
        prosePara.dispatchEvent(evt)
      }
      await act(async () => {
        firePointerDown('touch')
        prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') === null, 'touch double-click must NOT enter edit mode')

      await act(async () => {
        firePointerDown('pen')
        prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') === null, 'pen double-click must NOT enter edit mode')

      await act(async () => {
        firePointerDown('mouse')
        prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'mouse double-clicking prose paragraph must enter edit mode')
    } finally {
      mounted.unmount()
    }
  })

  test('Remote-node Vault UI: node Select picker, <nodeId> · <path> prefix + Offline badge, and clean offline EmptyState', TIMEOUT, async () => {
    const addedCalls: Array<Record<string, unknown>> = []
    const vaultsList = [
      { id: 'default', label: 'My Notes', nodeId: 'local', path: '/vaults/default', isDefault: true, exists: true, online: true },
      { id: 'remote-kb', label: 'Remote KB', nodeId: 'gpu-box', path: '/srv/kb', isDefault: false, exists: true, online: true },
      { id: 'offline-kb', label: 'Offline KB', nodeId: 'mac-mini', path: '/Users/dev/kb', isDefault: false, exists: false, online: false },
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

    const harness = createHarness({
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
          return {
            vaultDir: vault === 'remote-kb' ? '/srv/kb' : '/vaults/default',
            notes: [
              {
                path: 'README.md',
                title: vault === 'remote-kb' ? 'Remote Readme' : 'Local Readme',
                excerpt: 'Body',
                tags: [],
                modifiedAt: Date.now(),
                size: 20,
                folder: '',
              },
            ],
            tree: [
              {
                name: 'README.md',
                path: 'README.md',
                kind: 'file',
                title: vault === 'remote-kb' ? 'Remote Readme' : 'Local Readme',
                modifiedAt: Date.now(),
              },
            ],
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
    })

    const mounted = await harness.mount({})
    try {
      const { stageHost, sidebarSlot } = mounted
      assert.ok(sidebarSlot !== null)

      // 1) VaultSwitcher shows remote node prefix (`gpu-box · /srv/kb`) and `Offline` badge for offline remote vault
      await act(async () => {
        ;(sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      const popoverText = document.body.textContent ?? ''
      assert.ok(popoverText.includes('gpu-box · /srv/kb'), 'remote vault shows <nodeId> · <path>')
      assert.ok(popoverText.includes('mac-mini · /Users/dev/kb'), 'offline remote vault shows <nodeId> · <path>')
      assert.ok(popoverText.includes('Offline'), 'offline remote vault shows Offline badge')

      // 2) Switch to offline remote vault -> renders honest offline EmptyState without error crash
      const offlineItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Offline KB'),
      ) as HTMLButtonElement | undefined
      assert.ok(offlineItem !== undefined)
      await act(async () => {
        offlineItem.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const offlineStageText = stageHost.textContent ?? ''
      assert.ok(offlineStageText.includes('Remote node is offline'), 'active offline vault renders offline EmptyState title')
      assert.ok(offlineStageText.includes('mac-mini'), 'offline EmptyState names the offline node')
      assert.equal(EMOJI_RE.test(offlineStageText), false, 'offline EmptyState must contain zero Emoji')

      // 3) Open Link Folder drawer -> Select node picker renders Local + remote nodes (no native <select>) and submits nodeId
      await act(async () => {
        ;(sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement).click()
      })
      await flushMacrotask()
      await act(async () => {})
      const linkItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Link folder'),
      ) as HTMLButtonElement | undefined
      assert.ok(linkItem !== undefined)
      await act(async () => {
        linkItem.click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.equal(stageHost.querySelectorAll('select').length, 0, 'Link Folder drawer must never use native <select>')
      const nodeSelectTrigger = stageHost.querySelector('[role="combobox"], button.ui-select-trigger, [data-select-trigger]') as HTMLButtonElement | null
      assert.ok(nodeSelectTrigger !== null, 'Link Folder drawer must render Radix Select node picker')
      await act(async () => {
        nodeSelectTrigger.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const gpuOption = [...document.querySelectorAll('[role="option"]')].find((el) =>
        (el.textContent ?? '').includes('gpu-box'),
      ) as HTMLElement | undefined
      assert.ok(gpuOption !== undefined, 'node picker must list registered remote node gpu-box')
      await act(async () => {
        gpuOption.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const valSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      const pathInput = stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement | null
      const nameInput = stageHost.querySelector('input[placeholder="Defaults to folder name"]') as HTMLInputElement | null
      assert.ok(pathInput !== null && nameInput !== null)
      await act(async () => {
        valSetter?.call(pathInput, '/srv/remote-docs')
        pathInput.dispatchEvent(new Event('input', { bubbles: true }))
        valSetter?.call(nameInput, 'Remote Docs')
        nameInput.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => {
        buttonByText(stageHost, 'Link Folder').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(addedCalls, [{ nodeId: 'gpu-box', path: '/srv/remote-docs', label: 'Remote Docs' }])
    } finally {
      mounted.unmount()
    }
  })

  test('Sticky TabStrip Outline stays isolated to the active visible tab across <Activity> multi-tab switches', TIMEOUT, async () => {
    const noteAContent = '---\ntitle: "Alpha Doc"\n---\n\n## Shared Section\n\nAlpha part 1.\n\n## Alpha Deep\n\nAlpha part 2.'
    const noteA = {
      path: 'topics/alpha.md',
      title: 'Alpha Doc',
      content: noteAContent,
      ...noteLineMeta(noteAContent),
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 120,
      sha256: 'sha-alpha',
    }
    const noteBContent = '---\ntitle: "Beta Doc"\n---\n\n## Shared Section\n\nBeta part 1.\n\n## Beta Deep\n\nBeta part 2.'
    const noteB = {
      path: 'topics/beta.md',
      title: 'Beta Doc',
      content: noteBContent,
      ...noteLineMeta(noteBContent),
      tags: [],
      modifiedAt: MODIFIED_LINKED_MS,
      size: 120,
      sha256: 'sha-beta',
    }
    const multiIndex = {
      vaultDir: '/vaults/default',
      notes: [
        { path: noteA.path, title: noteA.title, excerpt: 'Alpha', tags: [], modifiedAt: noteA.modifiedAt, size: 120, folder: 'topics' },
        { path: noteB.path, title: noteB.title, excerpt: 'Beta', tags: [], modifiedAt: noteB.modifiedAt, size: 120, folder: 'topics' },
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
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(multiIndex)
        if (actionId === 'read') {
          return structuredClone(input['path'] === noteB.path ? noteB : noteA)
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: noteA.path })
    try {
      const { stageHost } = mounted
      await flushMacrotask()
      await act(async () => {})

      // Open Beta Doc via leading list toggle button -> card click opens second kept-alive <Activity> tab directly
      await act(async () => {
        ;(stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement).click()
      })
      const betaCard = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Beta Doc'),
      ) as HTMLButtonElement
      await act(async () => {
        betaCard.click()
      })
      await flushMacrotask()
      await act(async () => {})

      // Both Alpha and Beta <NoteReaderPane> DOM trees now exist in the DOM (<Activity> keep-alive)
      const surfaces = [...stageHost.querySelectorAll('.notes-reader-surface')] as HTMLElement[]
      assert.equal(surfaces.length, 2, 'both NoteReaderPane instances must remain mounted via <Activity>')
      const alphaSurface = surfaces.find((s) => (s.querySelector('h1.notes-doc-title')?.textContent ?? '') === 'Alpha Doc')!
      const betaSurface = surfaces.find((s) => (s.querySelector('h1.notes-doc-title')?.textContent ?? '') === 'Beta Doc')!
      assert.ok(alphaSurface !== undefined && betaSurface !== undefined)

      // Inject realistic rendered H2s inside each tab's .notes-reader-prose-host (since test MarkdownView renders flat text)
      const alphaProse = alphaSurface.querySelector('.notes-reader-prose-host') as HTMLElement
      const betaProse = betaSurface.querySelector('.notes-reader-prose-host') as HTMLElement
      const alphaH2Shared = document.createElement('h2')
      alphaH2Shared.textContent = 'Shared Section'
      const alphaH2Deep = document.createElement('h2')
      alphaH2Deep.textContent = 'Alpha Deep'
      alphaProse.appendChild(alphaH2Shared)
      alphaProse.appendChild(alphaH2Deep)

      const betaH2Shared = document.createElement('h2')
      betaH2Shared.textContent = 'Shared Section'
      const betaH2Deep = document.createElement('h2')
      betaH2Deep.textContent = 'Beta Deep'
      betaProse.appendChild(betaH2Shared)
      betaProse.appendChild(betaH2Deep)

      const scrolledTargets: HTMLElement[] = []
      for (const h of [alphaH2Shared, alphaH2Deep, betaH2Shared, betaH2Deep]) {
        h.scrollIntoView = (() => {
          scrolledTargets.push(h)
        }) as typeof h.scrollIntoView
      }

      // While Beta is active, clicking "Shared Section" in TabStrip Outline must scroll ONLY Beta's heading!
      const outlineTrigger1 = stageHost.querySelector(
        '.notes-tabstrip .helmx-tab-strip-trailing [data-notes-outline-trigger="true"]',
      ) as HTMLButtonElement
      assert.ok(outlineTrigger1 !== null)
      await act(async () => {
        outlineTrigger1.click()
      })
      const topItemBeta = stageHost.querySelector('[data-outline-top="true"]') as HTMLButtonElement | null
      assert.ok(topItemBeta !== null && (topItemBeta.textContent ?? '').includes('Beta Doc'))
      const betaSharedOpt = [...stageHost.querySelectorAll('.notes-outline-item[data-heading-id]')].find((el) =>
        (el.textContent ?? '').includes('Shared Section'),
      ) as HTMLButtonElement
      await act(async () => {
        betaSharedOpt.click()
      })
      assert.equal(scrolledTargets.length, 1)
      assert.ok(scrolledTargets[0] === betaH2Shared, 'must scroll active Beta tab heading, never hidden Alpha tab')

      // Switch active tab back to Alpha Doc -> Outline updates to Alpha Doc and scrolls ONLY Alpha's heading!
      const alphaTabAgain = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Alpha Doc'),
      ) as HTMLButtonElement
      await act(async () => {
        alphaTabAgain.click()
      })
      await act(async () => {})

      const outlineTrigger2 = stageHost.querySelector(
        '.notes-tabstrip .helmx-tab-strip-trailing [data-notes-outline-trigger="true"]',
      ) as HTMLButtonElement
      assert.ok(outlineTrigger2 !== null)
      await act(async () => {
        outlineTrigger2.click()
      })
      const topItemAlpha = stageHost.querySelector('[data-outline-top="true"]') as HTMLButtonElement | null
      assert.ok(topItemAlpha !== null && (topItemAlpha.textContent ?? '').includes('Alpha Doc'))
      const alphaSharedOpt = [...stageHost.querySelectorAll('.notes-outline-item[data-heading-id]')].find((el) =>
        (el.textContent ?? '').includes('Shared Section'),
      ) as HTMLButtonElement
      await act(async () => {
        alphaSharedOpt.click()
      })
      assert.equal(scrolledTargets.length, 2)
      assert.ok(scrolledTargets[1] === alphaH2Shared, 'after tab switch, must scroll active Alpha tab heading')
    } finally {
      mounted.unmount()
    }
  })

  test('Vault autoCommit switches in Manage/Link drawers and History drawer states (off/enable, empty entries, parent repo)', TIMEOUT, async () => {
    const addedCalls: Array<Record<string, unknown>> = []
    const updatedCalls: Array<Record<string, unknown>> = []
    let vaultsFetchCount = 0
    const vaultsList = [
      { id: 'default', label: 'Default Vault', nodeId: 'local', path: '/vaults/default', isDefault: true, exists: true, online: true, autoCommit: true },
      { id: 'ext-own', label: 'Own Repo', nodeId: 'local', path: '/vaults/own', isDefault: false, exists: true, online: true, autoCommit: false },
      { id: 'ext-parent', label: 'Parent Repo', nodeId: 'local', path: '/repo/notes', isDefault: false, exists: true, online: true, autoCommit: false },
    ]
    let historyScenario: 'own-off-empty' | 'parent-off' | 'parent-on' = 'own-off-empty'

    setBuiltinClientStub({
      docs: { meta: { rev: 0 }, sources: { vaults: vaultsList.slice(1) } },
      conversations: [],
    })

    const harness = createHarness({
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
            notes: [
              {
                path: 'doc.md',
                title: 'Vault Note',
                excerpt: 'Body',
                tags: [],
                modifiedAt: Date.now(),
                size: 20,
                folder: '',
              },
            ],
            tree: [{ name: 'doc.md', path: 'doc.md', kind: 'file', title: 'Vault Note', modifiedAt: Date.now() }],
            tags: [],
          }
        }
        if (actionId === 'read') {
          return {
            vault,
            path: 'doc.md',
            title: 'Vault Note',
            content: '---\ntitle: "Vault Note"\n---\n\nBody.\n',
            ...noteLineMeta('---\ntitle: "Vault Note"\n---\n\nBody.\n'),
            tags: [],
            modifiedAt: Date.now(),
            size: 36,
            sha256: 'sha-doc-1',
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
          if (historyScenario === 'own-off-empty') {
            const own = vaultsList.find((v) => v.id === 'ext-own')!
            return {
              gitAvailable: true,
              canInitGit: false,
              autoCommit: own.autoCommit,
              isOwnRepo: true,
              entries: [],
            }
          }
          if (historyScenario === 'parent-off') {
            return {
              gitAvailable: true,
              canInitGit: false,
              autoCommit: false,
              isOwnRepo: false,
              entries: [],
            }
          }
          return {
            gitAvailable: true,
            canInitGit: false,
            autoCommit: true,
            isOwnRepo: false,
            entries: [],
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ vault: 'ext-own', path: 'doc.md' })
    const { stageHost, sidebarSlot } = mounted
    try {
      await flushMacrotask()
      await act(async () => {})
      assert.ok(sidebarSlot !== null)

      // 1) Open Manage Vaults drawer: Default Vault has NO auto-commit switch; external vaults have switches
      const switcherBtn = sidebarSlot.querySelector('.notes-vault-switcher-trigger') as HTMLButtonElement
      await act(async () => {
        switcherBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const manageItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Manage vaults'),
      ) as HTMLButtonElement
      await act(async () => {
        manageItem.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const manageSwitches = [...stageHost.querySelectorAll('button[role="switch"]')] as HTMLButtonElement[]
      assert.equal(manageSwitches.length, 2, 'only external vaults (not Default Vault) render auto-commit switches')
      assert.equal(manageSwitches[0]!.getAttribute('aria-checked'), 'false')
      assert.ok((stageHost.textContent ?? '').includes('Requires this folder to be its own Git repository'))

      // Toggle external vault autoCommit ON -> calls update_vault({ id, autoCommit: true }) with auto-commit notice (NOT rename notice)
      await act(async () => {
        manageSwitches[0]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: true })
      assert.ok(
        harness.logs.notices.at(-1)?.message.includes('Enabled auto-commit'),
        'toggling autoCommit must show auto-commit notice, never rename notice',
      )

      // Toggle back OFF so we can test History drawer enable flow
      const manageSwitchesAfter = [...stageHost.querySelectorAll('button[role="switch"]')] as HTMLButtonElement[]
      await act(async () => {
        manageSwitchesAfter[0]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: false })

      // 2) Switch to Link Folder drawer -> autoCommit switch defaults OFF, toggling ON passes autoCommit: true to add_vault
      await act(async () => {
        buttonByText(stageHost, 'Link Folder').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const linkSwitch = stageHost.querySelector('button[role="switch"]') as HTMLButtonElement | null
      assert.ok(linkSwitch !== null, 'Link Folder drawer must render auto-commit switch')
      assert.equal(linkSwitch.getAttribute('aria-checked'), 'false')
      const pathInput = stageHost.querySelector('input[placeholder="/path/to/your/notes"]') as HTMLInputElement
      const valSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      await act(async () => {
        valSetter?.call(pathInput, '/vaults/new-auto')
        pathInput.dispatchEvent(new Event('input', { bubbles: true }))
        linkSwitch.click()
      })
      await flushMacrotask()
      await act(async () => {})
      await act(async () => {
        buttonByText(stageHost, 'Link Folder').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(addedCalls.length, 1)
      assert.equal(addedCalls[0]!['autoCommit'], true)

      // 3) History drawer on external own-repo vault with autoCommit=false & 0 commits shows banner + Enable auto-commit button
      await act(async () => {
        switcherBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const ownItem = [...document.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('Own Repo'),
      ) as HTMLButtonElement
      await act(async () => {
        ownItem.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const card = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Note'),
      ) as HTMLButtonElement
      await act(async () => {
        card.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
      await openDropdownMenu(tabMenuTrigger)
      await clickMenuItemByText(document.body, 'Version History')
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Auto-commit is off for this vault'))
      const fetchesBeforeEnable = vaultsFetchCount
      const enableBtn = buttonByText(stageHost, 'Enable auto-commit')
      await act(async () => {
        enableBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(updatedCalls.at(-1), { id: 'ext-own', autoCommit: true })
      assert.ok(vaultsFetchCount > fetchesBeforeEnable, 'enabling auto-commit from history drawer must refresh vaults cache')
      assert.equal((stageHost.textContent ?? '').includes('Auto-commit is off for this vault'), false)

      // Close drawer, re-open under parent-repo (isOwnRepo=false, autoCommit=false) -> shows parent repo notice and NO Enable button
      const closeBtn = stageHost.querySelector('button[aria-label="Close"]') as HTMLButtonElement
      await act(async () => {
        closeBtn.click()
      })
      historyScenario = 'parent-off'
      await openDropdownMenu(tabMenuTrigger)
      await clickMenuItemByText(document.body, 'Version History')
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('inside a parent Git repository'))
      assert.equal(
        [...stageHost.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Enable auto-commit')),
        false,
        'parent Git repo vault must NOT offer Enable auto-commit CTA',
      )
    } finally {
      mounted.unmount()
    }
  })
})
