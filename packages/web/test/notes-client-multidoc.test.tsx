/**
 * `builtin:notes` `multiDocHosted: true` single-layer workspace tab mode & shared SWR
 * vault/index cache DOM tests (plus `multiDocHosted: false` split-pane fallback check).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import { act } from 'react'
import { isApplePlatform } from '@helmx/protocol/browser'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  MODIFIED_OVERVIEW_MS,
  SAMPLE_INDEX,
  SAMPLE_NOTES,
  actClick,
  actKey,
  actType,
  buttonByText,
  clickAndSettle,
  clickMenuItemByText,
  createDeferred,
  createDomWysiwygLoader,
  createHarness,
  createNotesMemoryActions,
  findSidebarFile,
  loadNotesComponents,
  makeNoteFixture,
  noteLineMeta,
  openDropdownMenu,
  setWysiwygBody,
  settle,
  waitForCondition,
  waitForProseMirror,
  withNotesMounted,
} from './helpers/notes-client-harness.js'

const dispatchNotesCommand = (commandId: 'new-note' | 'edit-note' | 'ask-ai-note'): void => {
  window.dispatchEvent(
    new CustomEvent('helmx:shortcut', {
      detail: { action: 'run-plugin-command', panel: 'primary', pluginId: 'builtin:notes', commandId },
    }),
  )
}

describe('notes-client-multidoc', () => {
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

  test('multiDocHosted Base List Tab: omits inner TabStrip, opens peer note tabs via ctx.openScreen, updates folders/tags in-tab, and + New Note seeds one-shot edit mode', async () => {
    const createdDoc = makeNoteFixture('inbox/2026-12/fresh-note.md', 'fresh-note', '---\ntitle: ""\n---\n\n', {
      modifiedAt: MODIFIED_OVERVIEW_MS + 5000,
      size: 20,
      sha256: 'sha-fresh-1',
    })
    const mem = createNotesMemoryActions({
      onCreate: (_input, store) => {
        store[createdDoc.path] = createdDoc
        return structuredClone(createdDoc)
      },
    })

    await withNotesMounted(
      { locale: 'en', multiDocHosted: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      {},
      async ({ stageHost, sidebarSlot, topbarActionsSlot, getParams, getBeforeTabClose, harness }) => {
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        assert.equal(getBeforeTabClose(), null)
        assert.ok(harness.logs.tabMetaUpdates.some((m) => m.icon === 'book-open'))
        assert.ok(topbarActionsSlot.querySelector('button[aria-label="Refresh"]') !== null)
        assert.ok(buttonByText(topbarActionsSlot, 'Assistant') !== null)
        assert.ok(buttonByText(topbarActionsSlot, 'New Note') !== null)

        const topicsRow = [...sidebarSlot!.querySelectorAll('.notes-tree-dir-row')].find(
          (row) => (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics',
        )
        assert.ok(topicsRow !== undefined)
        await actClick(topicsRow.querySelector('.notes-tree-chevron'))
        const overviewFileBtn = findSidebarFile(sidebarSlot!, 'Vault Overview')

        const expectedOverviewOpen = {
          target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
          options: { tabMode: 'pinned', history: 'push' },
        }
        await actClick(overviewFileBtn)
        assert.equal(harness.logs.openScreens.length, 1)
        assert.deepEqual(harness.logs.openScreens[0], expectedOverviewOpen)
        assert.equal(getParams()['path'], undefined)
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)

        await act(async () => overviewFileBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
        assert.deepEqual(harness.logs.openScreens.at(-1), expectedOverviewOpen)

        await actClick(overviewFileBtn, isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
        assert.deepEqual(harness.logs.openScreens.at(-1), expectedOverviewOpen)

        const cardBtn = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
          (el.textContent ?? '').includes('Linked Guide'),
        )
        assert.ok(cardBtn !== undefined)
        await actClick(cardBtn)
        assert.deepEqual(harness.logs.openScreens.at(-1), {
          target: 'screen:builtin:notes/library?path=topics%2Flinked.md',
          options: { tabMode: 'pinned', history: 'push' },
        })

        const openCountBeforeFolder = harness.logs.openScreens.length
        await actClick(topicsRow.querySelector('.notes-tree-dir-btn'))
        assert.equal(getParams()['folder'], 'topics')
        assert.equal(harness.logs.openScreens.length, openCountBeforeFolder)

        await clickAndSettle(buttonByText(topbarActionsSlot, 'New Note'))
        assert.deepEqual(harness.logs.openScreens.at(-1), {
          target: 'screen:builtin:notes/library?path=inbox%2F2026-12%2Ffresh-note.md',
          options: { tabMode: 'pinned', history: 'push' },
        })
      },
    )

    await withNotesMounted(
      { locale: 'en', multiDocHosted: true, autoSaveDelayMs: 60_000, onAction: mem.onAction },
      { path: createdDoc.path },
      async ({ stageHost, topbarActionsSlot, harness }) => {
        await waitForProseMirror(stageHost)
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read').length, 0)
        assert.ok(buttonByText(topbarActionsSlot, 'Done') !== null)
        assert.ok(harness.logs.pinCount >= 1)
      },
    )

    await withNotesMounted(
      { locale: 'en', multiDocHosted: true, onAction: mem.onAction },
      { path: createdDoc.path },
      async ({ topbarActionsSlot }) => {
        assert.ok(buttonByText(topbarActionsSlot, 'Edit') !== null)
      },
    )
  })

  test('multiDocHosted Document Tab: non-blocking immediate note read, tabMeta bridge, compact docTopbarActions, pinTab on edit, peer navigation, and delete closes host tab', async () => {
    const deferredIndex = createDeferred<typeof SAMPLE_INDEX>()
    const richOverviewContent =
      '# Vault Overview\n\n## Architecture\n\nSee [Linked Guide](./linked.md).\n\n## Roadmap\n\nNext steps.'
    const mem = createNotesMemoryActions({
      onAction: (actionId, input) => {
        if (actionId === 'index') return deferredIndex.promise
        if (actionId === 'delete') {
          return { path: String(input['path'] ?? ''), deleted: true, deletedAssets: [], retainedAssets: [] }
        }
        return undefined
      },
    })
    mem.noteStore['topics/overview.md'] = {
      ...mem.noteStore['topics/overview.md']!,
      content: richOverviewContent,
      ...noteLineMeta(richOverviewContent),
    }

    await withNotesMounted(
      { locale: 'en', multiDocHosted: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, harness }) => {
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        assert.ok((stageHost.textContent ?? '').includes('Vault Overview'))
        assert.deepEqual(harness.logs.tabMetaUpdates.at(-1), {
          title: 'Vault Overview',
          icon: 'file-text',
          tooltip: 'topics/overview.md',
          dirty: false,
        })

        const topbarButtons = [...topbarActionsSlot.querySelectorAll('button')]
        assert.ok(topbarButtons.length <= 3)
        assert.ok(topbarActionsSlot.querySelector('button[aria-label="Document outline"]') !== null)
        assert.ok(topbarActionsSlot.querySelector('button[aria-label="Copy full note"]') === null)
        const editBtn = buttonByText(topbarActionsSlot, 'Edit')
        const moreBtn = topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement
        assert.ok(moreBtn !== null)

        const copiedPayloads: string[] = []
        const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => void copiedPayloads.push(text) },
        })
        try {
          await openDropdownMenu(moreBtn)
          const readingMenuLabels = [...stageHost.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
          for (const expected of [
            'Ask AI',
            'Version History',
            'Copy full note',
            'Copy path',
            'Reload from disk',
            'New Note',
            'Open Notes Assistant',
            'All Notes',
            'Delete',
          ]) {
            assert.ok(readingMenuLabels.some((label) => label.includes(expected)), `missing "${expected}"`)
          }

          await clickMenuItemByText(stageHost, 'Copy full note')
          await settle()
          assert.equal(copiedPayloads.length, 1)
          assert.ok(copiedPayloads[0]!.includes('# Vault Overview'))
          assert.ok(copiedPayloads[0]!.includes('See [Linked Guide](./linked.md).'))
          assert.equal(copiedPayloads[0]!.includes('tags:'), false)

          await openDropdownMenu(moreBtn)
          await clickMenuItemByText(stageHost, 'All Notes')
          assert.deepEqual(harness.logs.openScreens.at(-1), {
            target: 'screen:builtin:notes/library',
            options: { history: 'push' },
          })
        } finally {
          if (origClipboardDesc !== undefined) Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
          else delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }

        const linkedAnchor = [...stageHost.querySelectorAll('a')].find((a) => (a.textContent ?? '').includes('Linked Guide'))
        assert.ok(linkedAnchor !== undefined)
        await actClick(linkedAnchor)
        assert.deepEqual(harness.logs.openScreens.at(-1), {
          target: 'screen:builtin:notes/library?path=topics%2Flinked.md',
          options: { tabMode: 'pinned', history: 'push' },
        })

        await actClick(stageHost.querySelector('.notes-reader-folder-crumb .notes-breadcrumb-btn'))
        assert.deepEqual(harness.logs.openScreens.at(-1), {
          target: 'screen:builtin:notes/library?folder=topics',
          options: { history: 'push' },
        })

        assert.equal(harness.logs.pinCount, 0)
        await actClick(editBtn)
        await waitForProseMirror(stageHost)
        assert.equal(harness.logs.pinCount, 1)
        assert.ok(buttonByText(topbarActionsSlot, 'Done') !== null)

        await openDropdownMenu(topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement)
        const editingMenuLabels = [...stageHost.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        for (const label of ['Version History', 'Copy full note', 'Copy path', 'Reload from disk', 'Delete']) {
          assert.ok(editingMenuLabels.some((l) => l.includes(label)))
        }
        assert.equal(editingMenuLabels.some((l) => l.includes('Ask AI')), false)

        await act(async () => deferredIndex.resolve(structuredClone(SAMPLE_INDEX)))
        await settle()

        await clickMenuItemByText(stageHost, 'Delete')
        const confirmBtn = [...stageHost.querySelectorAll('[role="alertdialog"] button')].find(
          (b) => (b.textContent ?? '').trim() === 'Delete',
        )
        assert.ok(confirmBtn !== undefined)
        await clickAndSettle(confirmBtn)
        assert.ok(harness.logs.actions.some((a) => a.actionId === 'delete'))
        assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
      },
    )
  })

  test('multiDocHosted onBeforeTabClose: flushes clean/savable edits, vetoes & confirms discard on 409 conflict, then forces closeTab', async () => {
    const editorCounters = { mounts: 0, destroys: 0 }
    let failSaveWithConflict = false
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-saved',
      onSave: (input, store) => {
        if (failSaveWithConflict) throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 })
        const p = String(input['path'] ?? '')
        const content = String(input['content'] ?? '')
        store[p] = { ...store[p]!, content, sha256: 'sha-saved-2' }
        return {
          path: p,
          content,
          sha256: 'sha-saved-2',
          modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
          size: content.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader(editorCounters),
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, getBeforeTabClose, unmount, harness }) => {
        const beforeClose = getBeforeTabClose()
        assert.ok(beforeClose !== null)
        assert.equal(await beforeClose(), true)

        await actClick(buttonByText(topbarActionsSlot, 'Edit'))
        await waitForProseMirror(stageHost)
        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        assert.equal(harness.logs.tabMetaUpdates.at(-1)?.dirty, true)

        let flushedCloseAllowed = false
        await act(async () => {
          flushedCloseAllowed = await getBeforeTabClose()!()
        })
        assert.equal(flushedCloseAllowed, true)
        assert.ok(stageHost.querySelector('[role="alertdialog"]') === null)
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save').length, 1)
        unmount()
        assert.equal(editorCounters.destroys, 1)
      },
    )

    const conflictCounters = { mounts: 0, destroys: 0 }
    failSaveWithConflict = true
    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        autoSaveDelayMs: 60_000,
        editorLoader: createDomWysiwygLoader(conflictCounters),
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, getBeforeTabClose, harness }) => {
        await actClick(buttonByText(topbarActionsSlot, 'Edit'))
        await waitForProseMirror(stageHost)
        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))

        let allowed = true
        await act(async () => {
          allowed = await getBeforeTabClose()!()
        })
        assert.equal(allowed, false)
        assert.ok(stageHost.querySelector('[role="alertdialog"]') !== null)

        await actClick(buttonByText(stageHost, 'Keep editing'))
        assert.equal(harness.logs.closeTabCalls.length, 0)

        const destroysBefore = conflictCounters.destroys
        await act(async () => {
          allowed = await getBeforeTabClose()!()
        })
        assert.equal(allowed, false)
        await actClick(buttonByText(stageHost, 'Discard changes'))
        assert.ok(conflictCounters.destroys > destroysBefore)
        assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
      },
    )
  })

  test('Shared SWR cache dedupes concurrent vault/index fetches across kept-alive tabs and syncs updates on meta.rev', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let indexCalls = 0
    let vaultsCalls = 0
    let currentIndex = structuredClone(SAMPLE_INDEX)

    const onAction = (actionId: string, input: Record<string, unknown>) => {
      if (actionId === 'vaults') {
        vaultsCalls += 1
        return {
          vaults: [
            {
              id: 'default',
              label: 'Default Vault',
              nodeId: 'local',
              path: '/tmp-vault/notes',
              isDefault: true,
              exists: true,
              online: true,
            },
          ],
        }
      }
      if (actionId === 'index') {
        indexCalls += 1
        return structuredClone(currentIndex)
      }
      if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
      return {}
    }

    const mountedList = await createHarness({ locale: 'en', multiDocHosted: true, onAction }).mount({})
    const mountedDoc = await createHarness({ locale: 'en', multiDocHosted: true, onAction }).mount({
      path: 'topics/overview.md',
    })
    try {
      assert.equal(indexCalls, 1)
      assert.equal(vaultsCalls, 1)

      currentIndex = {
        ...structuredClone(SAMPLE_INDEX),
        notes: [
          {
            path: 'topics/brand-new.md',
            title: 'Brand New From Sync',
            excerpt: 'Synced across tabs.',
            modifiedAt: MODIFIED_OVERVIEW_MS + 9000,
            size: 40,
            folder: 'topics',
          },
          ...SAMPLE_INDEX.notes,
        ],
      }
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [] })
      await mountedList.rerender()
      await mountedDoc.rerender()
      await waitForCondition(() => (mountedList.stageHost.textContent ?? '').includes('Brand New From Sync'))
      assert.equal(indexCalls, 2)
    } finally {
      mountedDoc.unmount()
      mountedList.unmount()
    }
  })

  test('Hidden <Activity> tab (active: false) gates N/E/A single-key shortcuts and flushes dirty edits on hide; split pane (multiDocHosted: false) keeps inner TabStrip', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-flushed-on-hide' })
    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        initialActive: false,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, setActive, harness }) => {
        await act(async () => {
          dispatchNotesCommand('edit-note')
          dispatchNotesCommand('ask-ai-note')
          dispatchNotesCommand('new-note')
        })
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
        assert.equal(harness.logs.standbyCalls.length, 0)
        assert.ok(buttonByText(topbarActionsSlot, 'Edit') !== null)

        await setActive(true)
        await act(async () => dispatchNotesCommand('edit-note'))
        await waitForProseMirror(stageHost)
        assert.equal(harness.logs.pinCount, 1)

        await setWysiwygBody(stageHost, '# Vault Overview\n\nFlushed when hidden.')
        await setActive(false)
        await waitForCondition(() => harness.logs.actions.some((a) => a.actionId === 'save'))
      },
    )

    await withNotesMounted(
      { locale: 'en', isSplit: true, hostedSidebar: false, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost }) => {
        assert.ok(stageHost.querySelector('.notes-tabstrip') !== null)
        assert.ok(stageHost.querySelector('.notes-folders-popover-trigger') !== null)
      },
    )
  })

  test('Real React <Activity mode="hidden"> keep-alive: preserves live editor across hide->show, flushes on hide, vetoes hidden dirty close into ConfirmDialog, and pins active preview note on sidebar double-click', async () => {
    const editorCounters = { mounts: 0, destroys: 0 }
    let failSave = false
    let saveCalls = 0
    const mem = createNotesMemoryActions({
      onSave: (input) => {
        saveCalls += 1
        if (failSave) throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 })
        const content = String(input['content'] ?? '')
        return {
          path: String(input['path'] ?? ''),
          content,
          sha256: `sha-activity-${saveCalls}`,
          modifiedAt: MODIFIED_OVERVIEW_MS + saveCalls * 1000,
          size: content.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        wrapInActivity: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader(editorCounters),
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, sidebarSlot, topbarActionsSlot, setActive, getBeforeTabClose, harness }) => {
        const overviewBtn = findSidebarFile(sidebarSlot!, 'Vault Overview')
        assert.equal(harness.logs.pinCount, 0)
        await act(async () => overviewBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
        assert.equal(harness.logs.pinCount, 1)

        await actClick(buttonByText(topbarActionsSlot, 'Edit'))
        await waitForProseMirror(stageHost)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(editorCounters.destroys, 0)

        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        assert.equal(saveCalls, 0)

        await setActive(false)
        await waitForCondition(() => saveCalls === 1)
        assert.equal(editorCounters.destroys, 0)

        await setActive(true)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(editorCounters.destroys, 0)
        assert.ok(stageHost.querySelector('.helmx-md-host .ProseMirror') !== null)

        failSave = true
        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        await setActive(false)
        await waitForCondition(() => saveCalls === 2)

        let hiddenCloseAllowed = true
        await act(async () => {
          hiddenCloseAllowed = await getBeforeTabClose()!()
        })
        assert.equal(hiddenCloseAllowed, false)

        await setActive(true)
        assert.ok(stageHost.querySelector('[role="alertdialog"]') !== null)
        await actClick(buttonByText(stageHost, 'Discard changes'))
        assert.equal(editorCounters.destroys, 1)
        assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
      },
    )
  })

  test('KeepAliveBoundary hidden unmount destroys live editor deterministically and preserves VaultAssetBlobCache across hide->show before revoking on unmount', async () => {
    const editorCounters = { mounts: 0, destroys: 0 }
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlSeq = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      const url = `blob:keepalive-asset-${++urlSeq}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => void revokedUrls.push(url)

    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const imageContent = '---\ntitle: "KeepAlive Image Note"\n---\n\n![Arch](../../assets/2026-04/arch-demo.png)'
    const mem = createNotesMemoryActions()
    mem.noteStore[notePath] = {
      ...mem.noteStore[notePath]!,
      title: 'KeepAlive Image Note',
      content: imageContent,
      ...noteLineMeta(imageContent),
    }

    try {
      await withNotesMounted(
        {
          locale: 'en',
          multiDocHosted: true,
          wrapInActivity: true,
          autoSaveDelayMs: 60_000,
          metaRev: 1,
          editorLoader: createDomWysiwygLoader(editorCounters),
          onAction: mem.onAction,
          onFetchRoute: async (routePath, init) => {
            if ((init?.method ?? 'GET').toUpperCase() === 'GET' && routePath.startsWith('/assets?')) {
              return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                status: 200,
                headers: { 'content-type': 'image/png', 'content-disposition': 'inline; filename="arch-demo.png"' },
              })
            }
            return new Response('{}', { status: 404 })
          },
        },
        { path: notePath },
        async ({ stageHost, topbarActionsSlot, setActive, unmount, harness }) => {
          await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
          assert.equal(
            stageHost.querySelector('img.test-resolved-md-img')?.getAttribute('src'),
            'blob:keepalive-asset-1',
          )
          assert.equal(harness.logs.fetches.length, 1)
          assert.equal(createdUrls.length, 1)
          assert.equal(revokedUrls.length, 0)

          await setActive(false)
          assert.equal(revokedUrls.length, 0)

          await setActive(true)
          await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
          assert.equal(
            stageHost.querySelector('img.test-resolved-md-img')?.getAttribute('src'),
            'blob:keepalive-asset-1',
          )
          assert.equal(harness.logs.fetches.length, 1)
          assert.equal(createdUrls.length, 1)
          assert.equal(revokedUrls.length, 0)

          await actClick(buttonByText(topbarActionsSlot, 'Edit'))
          await waitForProseMirror(stageHost)
          assert.equal(editorCounters.mounts, 1)
          assert.equal(editorCounters.destroys, 0)

          await setActive(false)
          assert.equal(editorCounters.destroys, 0)
          assert.equal(revokedUrls.length, 0)

          unmount()
          assert.equal(editorCounters.destroys, 1)
          assert.deepEqual(revokedUrls, ['blob:keepalive-asset-1'])
        },
      )
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  test('multiDocHosted filename title rename replaces workspace tab in-place via replaceTarget and surfaces 409 already_exists inline', async () => {
    const mem = createNotesMemoryActions({
      onRename: (input, store) => {
        const oldPath = String(input['path'] ?? '')
        const title = String(input['title'] ?? '')
        if (title === 'Linked Guide') throw Object.assign(
          new Error('already exists'),
          { code: 'already_exists', status: 409 },
        )
        const newPath = `topics/${title}.md`
        const prev = store[oldPath]!
        delete store[oldPath]
        store[newPath] = { ...prev, path: newPath, title }
        mem.indexData.notes = mem.indexData.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title } : n))
        return {
          oldPath,
          path: newPath,
          title,
          updatedLinks: [],
          sha256: prev.sha256,
          modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
          size: prev.content.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }),
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, harness }) => {
        await actClick(buttonByText(topbarActionsSlot, 'Edit'))
        await waitForProseMirror(stageHost)

        const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
        assert.ok(titleInput !== null)

        await actType(titleInput, 'Linked Guide')
        await actKey(titleInput, 'Enter')
        await settle()
        assert.equal(harness.logs.openScreens.length, 0)
        assert.ok((stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists'))
        assert.equal(titleInput.value, 'Linked Guide')

        await actType(titleInput, 'System Architecture')
        await actKey(titleInput, 'Enter')
        await settle()
        assert.equal(harness.logs.openScreens.length, 1)
        assert.deepEqual(harness.logs.openScreens[0], {
          target: 'screen:builtin:notes/library?path=topics%2FSystem%20Architecture.md',
          options: {
            tabMode: 'pinned',
            history: 'replace',
            replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md',
          },
        })
      },
    )
  })

  test('multiDocHosted Document Tab `...` menu Move to... creates folder on the fly, invokes rename(newPath), and replaces workspace tab via replaceTarget', async () => {
    const mem = createNotesMemoryActions({
      onAction: (actionId, input) => {
        if (actionId === 'create_folder') {
          const p = String(input['path'] ?? '')
          mem.indexData.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] })
          return { path: p, created: true }
        }
        return undefined
      },
      onRename: (input, store) => {
        const oldPath = String(input['path'] ?? '')
        const newPath = String(input['newPath'] ?? '')
        const prev = store[oldPath]!
        delete store[oldPath]
        store[newPath] = { ...prev, path: newPath }
        return {
          oldPath,
          path: newPath,
          title: prev.title,
          updatedLinks: [],
          sha256: prev.sha256,
          modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
          size: prev.content.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }),
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, topbarActionsSlot, harness }) => {
        await openDropdownMenu(topbarActionsSlot.querySelector('button[aria-label="Note actions"]') as HTMLButtonElement)
        await clickMenuItemByText(stageHost, 'Move to...')

        await actClick(buttonByText(stageHost, 'New folder'))
        const newFolderInput = stageHost.querySelector(
          '.helmx-modal input[placeholder="e.g. projects/alpha"]',
        ) as HTMLInputElement
        assert.ok(newFolderInput !== null)
        await actType(newFolderInput, 'projects/q4', { dispatchChange: true })
        await clickAndSettle(buttonByText(stageHost, 'Move'))

        assert.deepEqual(
          harness.logs.actions.find((a) => a.actionId === 'create_folder')?.input,
          { path: 'projects/q4' },
        )
        assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, {
          path: 'topics/overview.md',
          newPath: 'projects/q4/overview.md',
        })
        assert.deepEqual(harness.logs.openScreens[0], {
          target: 'screen:builtin:notes/library?path=projects%2Fq4%2Foverview.md',
          options: {
            tabMode: 'pinned',
            history: 'replace',
            replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md',
          },
        })
      },
    )
  })

  test('offers a Close tab action alongside Retry when reading a deleted or missing note fails', async () => {
    await withNotesMounted(
      {
        locale: 'en',
        multiDocHosted: true,
        onAction: async (actionId) => {
          if (actionId === 'read') throw new Error('Note not found: topics/deleted.md')
          return undefined
        },
      },
      { path: 'topics/deleted.md' },
      async ({ stageHost, harness }) => {
        await settle()
        assert.ok(stageHost.textContent?.includes('Note not found: topics/deleted.md'))
        await actClick(buttonByText(stageHost, 'Close tab'))
        assert.equal(harness.logs.closeTabCalls.length, 1)
      },
    )
  })
})
