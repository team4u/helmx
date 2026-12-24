import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act } from 'react'
import { isApplePlatform } from '@helmx/protocol/browser'
import { setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  MODIFIED_OVERVIEW_MS, SAMPLE_INDEX, SAMPLE_NOTES, actClick, actKey, actType, buttonByText,
  clickAndSettle, clickMenuItemByText, createDeferred, createDomWysiwygLoader, createHarness,
  createNotesMemoryActions, dispatchNotesCommand, e, findCardMain, findSidebarFile, findTabItem, findTabTrigger, getWysiwygBody, makeNoteFixture,
  expandSidebarDir, makePngResponse, makeVault, noteLineMeta, openDropdownMenu, setWysiwygBody, settle,
  setupNotesTestSuite, toggleBoldViaSelectionBar, waitForCondition, waitForProseMirror, withBlobUrlMock, withMockClipboard,
  withNotesHost, withNotesMounted,
} from './helpers/notes-client-harness.js'

const pinnedPush = (target: string) => ({ target, options: { tabMode: 'pinned', history: 'push' } })

describe('notes-client-multidoc', () => {
  setupNotesTestSuite()

  test('the library opens peer documents and seeds new notes for editing once', async () => {
    const createdDoc = makeNoteFixture('inbox/2026-12/fresh-note.md', 'fresh-note', '---\ntitle: ""\n---\n\n', { modifiedAt: MODIFIED_OVERVIEW_MS + 5000, size: 20, sha256: 'sha-fresh-1' })
    const mem = createNotesMemoryActions({ onCreate: (_in, store) => structuredClone((store[createdDoc.path] = createdDoc)) })

    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, {}, async ({ stageHost, sidebarSlot, topbarActionsSlot, getParams, getBeforeTabClose, harness }) => {
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null && getBeforeTabClose() === null && harness.logs.tabMetaUpdates.some((m) => m.icon === 'book-open'))
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Refresh"]') === null && buttonByText(topbarActionsSlot, 'Assistant') !== null && buttonByText(topbarActionsSlot, 'New Note') !== null)

      const topicsRow = [...sidebarSlot!.querySelectorAll('.notes-tree-dir-row')].find((r) => (r.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics')!
      await actClick(topicsRow.querySelector('.notes-tree-chevron'))
      const overviewBtn = findSidebarFile(sidebarSlot!, 'Vault Overview')
      const expected = pinnedPush('screen:builtin:notes/library?path=topics%2Foverview.md')

      await actClick(overviewBtn)
      assert.deepEqual(harness.logs.openScreens, [expected])
      assert.ok(getParams()['path'] === undefined && stageHost.querySelector('.notes-tabstrip') === null)
      await act(async () => overviewBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
      assert.deepEqual(harness.logs.openScreens, [expected, expected])
      await actClick(overviewBtn, isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
      assert.deepEqual(harness.logs.openScreens, [expected, expected, expected])

      await actClick(findCardMain(stageHost, 'Linked Guide'))
      assert.deepEqual(harness.logs.openScreens.at(-1), pinnedPush('screen:builtin:notes/library?path=topics%2Flinked.md'))

      const openCount = harness.logs.openScreens.length
      await actClick(topicsRow.querySelector('.notes-tree-dir-btn'))
      assert.ok(getParams()['folder'] === 'topics' && harness.logs.openScreens.length === openCount)

      await clickAndSettle(buttonByText(topbarActionsSlot, 'New Note'))
      assert.deepEqual(harness.logs.openScreens.at(-1), pinnedPush('screen:builtin:notes/library?path=inbox%2F2026-12%2Ffresh-note.md'))
    })

    await withNotesHost({ locale: 'en', onAction: mem.onAction }, {}, async ({ host, openNote, store }) => {
      const sidebar = host.querySelector('.sidebar-plugin-slot')!
      await expandSidebarDir(sidebar, 'topics')
      const modifier = isApplePlatform() ? { metaKey: true } : { ctrlKey: true }
      const activeTab = () => {
        const { activeKey, tabs } = store.getWorkspaceTabs().strip
        const tab = tabs.find(({ key }) => key === activeKey)
        assert.ok(tab)
        return tab
      }
      const primaryTarget = store.getNavSlice().primaryTarget
      const linkedBtn = findSidebarFile(sidebar, 'Linked Guide')
      await act(async () => { linkedBtn.focus() })
      await actKey(linkedBtn, 'Enter', modifier)
      assert.equal(store.getNavSlice().rightOpen, true)
      assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'topics/linked.md' } })
      assert.deepEqual(store.getNavSlice().primaryTarget, primaryTarget)
      assert.ok(document.activeElement === linkedBtn)

      const overviewBtn = findSidebarFile(sidebar, 'Vault Overview')
      await act(async () => { overviewBtn.focus() })
      await actClick(overviewBtn, { shiftKey: true })
      assert.equal(store.getNavSlice().rightOpen, true)
      assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { path: 'topics/overview.md' } })
      assert.deepEqual(store.getNavSlice().primaryTarget, primaryTarget)
      assert.ok(document.activeElement === overviewBtn)

      await openNote('topics/overview.md', 'preview')
      const preview = activeTab()
      assert.equal(preview.preview, true)
      await actClick(findSidebarFile(sidebar, 'Vault Overview'), modifier)
      const pinned = activeTab()
      assert.equal(pinned.key, preview.key)
      assert.equal(pinned.preview, false)
    })

    await withNotesHost({ locale: 'en', strictMode: true, autoSaveDelayMs: 60_000, onAction: mem.onAction }, { path: createdDoc.path }, async ({ pane, harness }) => {
      assert.ok(buttonByText(pane(), 'Done') !== null)
      await waitForProseMirror(pane())
      const title = pane().querySelector<HTMLTextAreaElement>('.notes-wysiwyg-title-input')
      assert.ok(title !== null && document.activeElement === title)
      assert.equal(harness.logs.actions.filter(({ actionId }) => actionId === 'read').length, 0)
    })
    await withNotesMounted({ locale: 'en', observeHost: true, onAction: mem.onAction }, { path: createdDoc.path }, ({ topbarActionsSlot }) => { assert.ok(buttonByText(topbarActionsSlot, 'Edit') !== null) })
  })

  test('document reads are independent of the index and report metadata, pinning and deletion to the host', async () => {
    const deferredIndex = createDeferred<typeof SAMPLE_INDEX>()
    const rich = '# Vault Overview\n\n## Architecture\n\nSee [Linked Guide](./linked.md).\n\n## Roadmap\n\nNext steps.'
    const mem = createNotesMemoryActions({
      onAction: (id, input) => id === 'index' ? deferredIndex.promise : id === 'delete' ? { path: String(input['path'] ?? ''), deleted: true, deletedAssets: [], retainedAssets: [] } : undefined,
    })
    mem.noteStore['topics/overview.md'] = { ...mem.noteStore['topics/overview.md']!, content: rich, ...noteLineMeta(rich) }

    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, headerTitleSlot, harness }) => {
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null && (stageHost.textContent ?? '').includes('Vault Overview'))
      assert.deepEqual(harness.logs.tabMetaUpdates.at(-1), { title: 'Vault Overview', icon: 'file-text', tooltip: 'topics/overview.md', dirty: false })
      assert.ok(topbarActionsSlot.querySelectorAll('button').length <= 3 && topbarActionsSlot.querySelector('button[aria-label="Document outline"]') !== null && topbarActionsSlot.querySelector('button[aria-label="Copy full note"]') === null)
      // Main-stage document tabs keep the host frame title; only split frames hand the title area over.
      assert.equal(harness.logs.titleClaims.filter((c) => c.claimed).length, 0)
      assert.equal(headerTitleSlot!.childElementCount, 0)
      const editBtn = buttonByText(topbarActionsSlot, 'Edit')
      const moreBtn = topbarActionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Note actions"]')!

      await withMockClipboard(async (clip) => {
        await openDropdownMenu(moreBtn)
        const labels = [...stageHost.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        for (const exp of ['Ask AI', 'Version History', 'Copy full note', 'Copy path', 'Reload from disk', 'New Note', 'Open Notes Assistant', 'All Notes', 'Delete']) assert.ok(labels.some((l) => l.includes(exp)))
        await clickMenuItemByText(stageHost, 'Copy full note'); await settle()
        assert.ok(clip.copied.length === 1 && clip.copied[0]!.includes('# Vault Overview') && clip.copied[0]!.includes('See [Linked Guide](./linked.md).') && !clip.copied[0]!.includes('tags:'))
        await openDropdownMenu(moreBtn); await clickMenuItemByText(stageHost, 'All Notes')
        assert.deepEqual(harness.logs.openScreens.at(-1), { target: 'screen:builtin:notes/library', options: { history: 'push' } })
      })

      await actClick([...stageHost.querySelectorAll('a')].find((a) => (a.textContent ?? '').includes('Linked Guide')))
      assert.deepEqual(harness.logs.openScreens.at(-1), pinnedPush('screen:builtin:notes/library?path=topics%2Flinked.md'))
      await actClick(stageHost.querySelector('.notes-reader-folder-crumb .notes-breadcrumb-btn'))
      assert.deepEqual(harness.logs.openScreens.at(-1), { target: 'screen:builtin:notes/library?folder=topics', options: { history: 'push' } })

      assert.equal(harness.logs.pinCount, 0)
      await actClick(editBtn); await waitForProseMirror(stageHost)
      assert.equal(harness.logs.pinCount, 1); assert.ok(buttonByText(topbarActionsSlot, 'Done') !== null)

      await openDropdownMenu(topbarActionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Note actions"]')!)
      const editLabels = [...stageHost.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
      for (const l of ['Version History', 'Copy full note', 'Copy path', 'Reload from disk', 'Delete']) assert.ok(editLabels.some((x) => x.includes(l)))
      assert.equal(editLabels.some((l) => l.includes('Ask AI')), false)

      await act(async () => deferredIndex.resolve(structuredClone(SAMPLE_INDEX))); await settle()
      await clickMenuItemByText(stageHost, 'Delete')
      await clickAndSettle([...stageHost.querySelectorAll('[role="alertdialog"] button')].find((b) => (b.textContent ?? '').trim() === 'Delete'))
      assert.ok(harness.logs.actions.some((a) => a.actionId === 'delete'))
      assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
    })
  })

  test('Markdown note links verify before opening a host tab, discard stale reads, and seed content with its anchor', async () => {
    const source = 'topics/overview.md'
    const linked = 'topics/linked.md'
    const missing = 'topics/missing.md'
    const slowPath = 'topics/slow.md'
    const slow = createDeferred<ReturnType<typeof makeNoteFixture>>()
    const text = '[Missing](./missing.md) [Slow](./slow.md) [Linked](./linked.md#chapter)'
    const mem = createNotesMemoryActions({
      notes: {
        [source]: makeNoteFixture(source, 'Source', text),
        [linked]: makeNoteFixture(linked, 'Linked', '## Chapter\n\nVerified content.'),
      },
      onAction: (id, input) => {
        if (id !== 'read') return
        if (input['path'] === slowPath) return slow.promise
        if (input['path'] === missing) throw Object.assign(new Error('Not found on disk'), { code: 'not_found', details: { path: missing } })
      },
    })
    const harness = await createHarness({ locale: 'en', observeHost: true, onAction: mem.onAction })
    const current = await harness.mount({ path: source })
    try {
      const link = (label: string) => [...current.stageHost.querySelectorAll('.notes-markdown-body a')].find((el) => el.textContent === label)!
      await clickAndSettle(link('Missing'))
      assert.deepEqual(harness.logs.notices, [{ message: `File not found: ${missing}`, tone: 'error' }])
      assert.ok(current.getParams()['path'] === source && harness.logs.openScreens.length === 0)

      await actClick(link('Slow'))
      await clickAndSettle(link('Linked'))
      await act(async () => slow.resolve(makeNoteFixture(slowPath, 'Slow', 'Slow response.')))
      assert.deepEqual(harness.logs.openScreens, [pinnedPush('screen:builtin:notes/library?path=topics%2Flinked.md&anchor=chapter')])

      const target = await harness.mount({ path: linked, anchor: 'chapter' })
      try {
        assert.match(target.stageHost.textContent ?? '', /Verified content/)
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read' && a.input['path'] === linked).length, 1)
      } finally {
        target.unmount()
      }
    } finally {
      current.unmount()
    }
  })

  test('host close guard flushes clean/savable edits, vetoes & confirms discard on 409 conflict, then forces closeTab', async () => {
    let fail409 = false
    const mem = createNotesMemoryActions({ beforeSave: () => { if (fail409) throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 }) } })

    const c1 = { mounts: 0, destroys: 0 }
    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader(c1), onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, getBeforeTabClose, unmount, harness }) => {
      assert.equal(await getBeforeTabClose()!(), true)
      await actClick(buttonByText(topbarActionsSlot, 'Edit')); await waitForProseMirror(stageHost)
      await toggleBoldViaSelectionBar(stageHost)
      assert.equal(harness.logs.tabMetaUpdates.at(-1)?.dirty, true)
      let allowed = false; await act(async () => { allowed = await getBeforeTabClose()!() })
      assert.ok(allowed && stageHost.querySelector('[role="alertdialog"]') === null && harness.logs.actions.filter((a) => a.actionId === 'save').length === 1)
      unmount(); assert.equal(c1.destroys, 1)
    })

    const c2 = { mounts: 0, destroys: 0 }; fail409 = true
    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, editorLoader: createDomWysiwygLoader(c2), onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, getBeforeTabClose, harness }) => {
      await actClick(buttonByText(topbarActionsSlot, 'Edit')); await waitForProseMirror(stageHost)
      await toggleBoldViaSelectionBar(stageHost)
      let allowed = true; await act(async () => { allowed = await getBeforeTabClose()!() })
      assert.ok(!allowed && stageHost.querySelector('[role="alertdialog"]') !== null)
      await actClick(buttonByText(stageHost, 'Keep editing')); assert.equal(harness.logs.closeTabCalls.length, 0)
      const destroysBefore = c2.destroys
      await act(async () => { allowed = await getBeforeTabClose()!() }); assert.equal(allowed, false)
      await actClick(buttonByText(stageHost, 'Discard changes'))
      assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }])
      assert.equal(c2.destroys, destroysBefore)
    })
  })

  test('Shared SWR cache dedupes concurrent vault/index fetches across kept-alive tabs and syncs updates on meta.rev', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let [indexCalls, vaultsCalls] = [0, 0]
    let currentIndex = structuredClone(SAMPLE_INDEX)
    const onAction = (id: string, input: Record<string, unknown>) =>
      id === 'vaults' ? (vaultsCalls += 1, { vaults: [makeVault('default', 'Default Vault', '/tmp-vault/notes')] })
      : id === 'index' ? (indexCalls += 1, structuredClone(currentIndex))
      : id === 'read' ? structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')]) : {}
    const mountedList = await createHarness({ locale: 'en', observeHost: true, onAction }).mount({})
    const mountedDoc = await createHarness({ locale: 'en', observeHost: true, onAction }).mount({ path: 'topics/overview.md' })
    try {
      assert.deepEqual([indexCalls, vaultsCalls], [1, 1])
      currentIndex = { ...structuredClone(SAMPLE_INDEX), notes: [{ path: 'topics/brand-new.md', title: 'Brand New From Sync', excerpt: 'Synced across tabs.', modifiedAt: MODIFIED_OVERVIEW_MS + 9000, size: 40, folder: 'topics' }, ...SAMPLE_INDEX.notes] }
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [] })
      await mountedList.rerender(); await mountedDoc.rerender()
      await waitForCondition(() => (mountedList.stageHost.textContent ?? '').includes('Brand New From Sync'))
      assert.equal(indexCalls, 2)
    } finally { mountedDoc.unmount(); mountedList.unmount() }
  })

  test('Inactive host tabs gate N/E/A shortcuts and flush dirty edits on hide', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-flushed-on-hide' })
    await withNotesMounted({ locale: 'en', observeHost: true, initialActive: false, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, setActive, harness }) => {
      await act(async () => { dispatchNotesCommand('edit-note'); dispatchNotesCommand('ask-ai-note'); dispatchNotesCommand('new-note') })
      assert.ok(harness.logs.actions.filter((a) => a.actionId === 'create').length === 0 && harness.logs.standbyCalls.length === 0 && buttonByText(topbarActionsSlot, 'Edit') !== null)
      await setActive(true); await act(async () => dispatchNotesCommand('edit-note')); await waitForProseMirror(stageHost); assert.equal(harness.logs.pinCount, 1)
      await setWysiwygBody(stageHost, '# Vault Overview\n\nFlushed when hidden.'); await setActive(false)
      await waitForCondition(() => harness.logs.actions.some((a) => a.actionId === 'save'))
    })
    await withNotesMounted({ locale: 'en', isSplit: true, hostedSidebar: false, onAction: mem.onAction }, { path: 'topics/overview.md' }, ({ stageHost, headerTitleSlot }) => {
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
      // Un-hosted fallback (no host title slot): the leading navigation stays inside the screen's own header.
      assert.ok(stageHost.querySelector('.screen-header .notes-folders-popover-trigger') !== null && stageHost.querySelector('.notes-doc-list-btn') !== null)
    })
  })

  test('split document and library frames expose their own header controls', async () => {
    const mem = createNotesMemoryActions()
    const outlineBody = '# Vault Overview\n\n## Details\n\nSee the spec.\n\n## More\n\nBody.'
    mem.noteStore['topics/overview.md'] = { ...mem.noteStore['topics/overview.md']!, content: outlineBody, ...noteLineMeta(outlineBody) }
    await withNotesMounted({ locale: 'en', isSplit: true, observeHost: true, metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, headerTitleSlot, harness }) => {
      await waitForCondition(() => buttonByText(topbarActionsSlot, 'Edit') !== null && stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.ok(harness.logs.tabMetaUpdates.some((m) => m.title === 'Vault Overview' && m.icon === 'file-text' && m.tooltip === 'topics/overview.md'))
      assert.ok(topbarActionsSlot.querySelector('[data-notes-outline-trigger="true"]') !== null && topbarActionsSlot.querySelector('button[aria-label="Note actions"]') !== null)
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Refresh"]') === null && topbarActionsSlot.querySelector('button[aria-label="Open Notes Assistant"]') === null && topbarActionsSlot.querySelector('button[aria-label="New Note"]') === null)
      // The frame topbar no longer repeats the note title (tab label + body H1 already name it):
      // the screen claims the host title area for its leading navigation and the host drops the frame icon.
      assert.deepEqual(harness.logs.titleClaims.at(-1), { claimed: true, hideIcon: true })
      assert.ok(headerTitleSlot!.querySelector('.pane-header-leading') !== null && headerTitleSlot!.querySelector('.notes-doc-list-btn') !== null && headerTitleSlot!.querySelector('.notes-folders-popover-trigger') !== null)
      assert.ok(topbarActionsSlot.querySelector('.notes-folders-popover-trigger') === null && topbarActionsSlot.querySelector('.notes-doc-list-btn') === null)
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null)

      await actClick(headerTitleSlot!.querySelector('.notes-doc-list-btn')); await settle()
      assert.ok(harness.logs.splitScreens.some((target) => target.includes('screen:builtin:notes/library') && !target.includes('path=')))
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Edit"]') !== null)
    })
    await withNotesMounted({ locale: 'en', isSplit: true, observeHost: true, metaRev: 1, onAction: mem.onAction }, {}, async ({ stageHost, topbarActionsSlot, headerTitleSlot, harness }) => {
      await waitForCondition(() => topbarActionsSlot.querySelector('button[aria-label="Open Notes Assistant"]') !== null)
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Refresh"]') === null)
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Open Notes Assistant"]') !== null && buttonByText(topbarActionsSlot, 'New Note') !== null)
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null && stageHost.querySelector('.notes-stream-header .notes-folders-popover-trigger') !== null)
      assert.ok(topbarActionsSlot.querySelector('button[aria-label="Edit"]') === null && topbarActionsSlot.querySelector('[data-notes-outline-trigger="true"]') === null)
      // The library tab keeps the host title ("Notes Library") and never claims the title area.
      assert.equal(harness.logs.titleClaims.filter((c) => c.claimed).length, 0)
      assert.equal(headerTitleSlot!.childElementCount, 0)
    })
  })

  test('merged host navigation keeps the document title in the frame topbar and opens the selectable folder tree from `...` → Folders', async () => {
    const mem = createNotesMemoryActions()
    const hostNavigation = { merged: true, leading: e('button', { className: 'right-stage-back-btn' }, 'back'), trailing: e('button', { className: 'right-stage-tab-count-btn' }, '2') }
    await withNotesMounted({ locale: 'en', isSplit: true, observeHost: true, hostNavigation, metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ topbarActionsSlot, headerTitleSlot, harness }) => {
      await waitForCondition(() => buttonByText(topbarActionsSlot, 'Edit') !== null)
      // No title-area claim and no leading buttons: the host keeps the document title between back and `[N]`.
      assert.equal(harness.logs.titleClaims.filter((c) => c.claimed).length, 0)
      assert.equal(headerTitleSlot!.childElementCount, 0)
      assert.ok(topbarActionsSlot.querySelector('.notes-folders-popover-trigger') === null && topbarActionsSlot.querySelector('.notes-doc-list-btn') === null)

      // `...` → Folders opens the real directory tree (no "library" duplicate: All Notes already exists).
      await openDropdownMenu(topbarActionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Note actions"]')!)
      const labels = [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
      assert.equal(labels[0], 'Folders')
      assert.ok(labels.some((l) => l.startsWith('Version History')))
      assert.equal(labels.some((l) => l === 'Notes list'), false)
      await clickMenuItemByText(document.body, 'Folders')
      await waitForCondition(() => document.querySelector('.notes-folders-popover') !== null)
      assert.ok(document.querySelector('[role="menu"]') === null)
      assert.ok(document.querySelector('.notes-folders-popover .notes-tree-dir-row') !== null)

      // Picking a note from the tree navigates this split frame and dismisses the tree.
      await expandSidebarDir(document.querySelector('.notes-folders-popover')!, 'topics')
      await actClick(findSidebarFile(document.querySelector('.notes-folders-popover')!, 'Linked Guide'))
      await waitForCondition(() => document.querySelector('.notes-folders-popover') === null)
      assert.equal(harness.logs.splitScreens.at(-1), 'screen:builtin:notes/library?path=topics%2Flinked.md')
    })
  })

  test('split document frame registers a dirty close guard and discards a draft through its own frame close callback', async () => {
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-split-guard',
      beforeSave: () => { throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 }) },
    })
    await withNotesMounted({ locale: 'en', isSplit: true, observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader(), onAction: mem.onAction }, { path: 'topics/overview.md', anchor: 'L3' }, async ({ stageHost, topbarActionsSlot, getBeforeTabClose, harness }) => {
      await waitForCondition(() => buttonByText(topbarActionsSlot, 'Edit') !== null)
      assert.equal(await getBeforeTabClose()!(), true)
      await actClick(buttonByText(topbarActionsSlot, 'Edit')); await waitForProseMirror(stageHost)
      await toggleBoldViaSelectionBar(stageHost)
      await waitForCondition(() => harness.logs.tabMetaUpdates.at(-1)?.dirty === true)
      let allowed = true; await act(async () => { allowed = await getBeforeTabClose()!() })
      assert.equal(allowed, false)
      assert.ok(stageHost.querySelector('[role="alertdialog"]') !== null)
      await actClick(buttonByText(stageHost, 'Discard changes'))
      assert.deepEqual(harness.logs.closeTabCalls, [{ force: true }]); assert.deepEqual(harness.logs.closeScreens, [])
    })
  })

  test('right-stage tabs keep the editor alive and own the dirty close guard', async () => {
    const editor = { mounts: 0, destroys: 0 }
    const mem = createNotesMemoryActions({ beforeSave: () => { throw Object.assign(new Error('409 conflict'), { code: 'conflict', status: 409 }) } })
    await withNotesHost({ isSplit: true, autoSaveDelayMs: 60_000, editorLoader: createDomWysiwygLoader(editor), onAction: mem.onAction }, {}, async ({ host, pane, openNote, getParams }) => {
      await openNote('topics/overview.md', 'preview')
      await actClick(buttonByText(pane(), 'Edit'))
      await waitForProseMirror(pane())
      await setWysiwygBody(pane(), 'Right-stage draft')
      await openNote('topics/linked.md')
      assert.equal(editor.destroys, 0)
      await actClick(findTabTrigger(host, 'Vault Overview'))
      assert.equal(editor.mounts, 1)
      assert.equal(getWysiwygBody(pane()), 'Right-stage draft')
      await clickAndSettle(findTabItem(host, 'Vault Overview').querySelector('.helmx-tab-strip-close'))
      await clickAndSettle(buttonByText(pane(), 'Discard changes'))
      assert.equal(editor.destroys, 1)
      assert.equal(getParams()['path'], 'topics/linked.md')
    })
  })

  test.each([
    { scenario: 'workspace save', isSplit: false, rename: false, conflict: false },
    { scenario: 'right-stage save and rename', isSplit: true, rename: true, conflict: false },
    { scenario: 'workspace save conflict', isSplit: false, rename: false, conflict: true },
  ])('close waits for an in-flight Done ($scenario)', async ({ isSplit, rename, conflict }) => {
    const originalPath = 'topics/overview.md'
    const savedPath = rename ? 'topics/Renamed while closing.md' : originalPath
    const draft = 'Body saved by the in-flight Done.'
    const save = createDeferred<void>()
    const renameGate = createDeferred<void>()
    const mem = createNotesMemoryActions({
      beforeSave: () => save.promise,
      onAction: async (id) => { if (id === 'rename') await renameGate.promise },
    })
    await withNotesHost({ isSplit, autoSaveDelayMs: 60_000, onAction: mem.onAction }, {}, async ({ host, pane, openNote, getParams, harness }) => {
      const writes = () => harness.logs.actions.filter(({ actionId }) => actionId === 'save' || actionId === 'rename')
      try {
        await openNote('topics/linked.md')
        await openNote(originalPath)
        const editor = pane()
        await actClick(buttonByText(editor, 'Edit'))
        await waitForProseMirror(editor)
        await setWysiwygBody(editor, draft)
        if (rename) await actType(editor.querySelector<HTMLTextAreaElement>('.notes-wysiwyg-title-input')!, 'Renamed while closing')
        await actClick(buttonByText(editor, 'Done'))
        await waitForCondition(() => writes().length === 1)
        assert.equal(writes()[0]?.actionId, 'save')

        await actClick(findTabItem(host, 'Vault Overview').querySelector('.helmx-tab-strip-close'))
        assert.equal(getParams()['path'], originalPath)
        assert.ok(editor.querySelector('[role="alertdialog"]') === null)
        assert.equal(writes().length, 1)

        if (conflict) {
          await act(async () => save.reject(Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })))
          await waitForCondition(() => editor.querySelector('[role="alertdialog"]') !== null)
          await actClick(buttonByText(editor, 'Keep editing'))
          assert.equal(getParams()['path'], originalPath)
          assert.equal(getWysiwygBody(editor), draft)
          assert.equal(writes().length, 1)
          return
        }
        await act(async () => save.resolve())
        if (rename) {
          await waitForCondition(() => writes().some(({ actionId }) => actionId === 'rename'))
          assert.equal(getParams()['path'], originalPath)
          assert.ok(editor.querySelector('[role="alertdialog"]') === null)
          await act(async () => renameGate.resolve())
        }
        await waitForCondition(() => !editor.isConnected && getParams()['path'] === 'topics/linked.md')
        assert.deepEqual(writes().map(({ actionId }) => actionId), rename ? ['save', 'rename'] : ['save'])
        assert.equal(mem.noteStore[savedPath]?.content, draft)
        assert.deepEqual(harness.logs.openScreens, [])
        assert.deepEqual(harness.logs.splitScreens, [])
      } finally {
        await act(async () => { save.resolve(); renameGate.resolve() })
      }
    })
  })

  test('KeepAliveBoundary hidden unmount destroys live editor deterministically and preserves VaultAssetBlobCache across hide->show before revoking on unmount', async () => {
    const c = { mounts: 0, destroys: 0 }; const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const imageContent = '---\ntitle: "KeepAlive Image Note"\n---\n\n![Arch](../../assets/2026-04/arch-demo.png)'
    const mem = createNotesMemoryActions({ beforeSave: () => { throw new Error('offline') } })
    mem.noteStore[notePath] = { ...mem.noteStore[notePath]!, title: 'KeepAlive Image Note', content: imageContent, ...noteLineMeta(imageContent) }

    await withBlobUrlMock('keepalive-asset', async ({ created, revoked }) => {
      await withNotesMounted({
        locale: 'en', observeHost: true, wrapInActivity: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader(c), onAction: mem.onAction,
        onFetchRoute: async (p, init) => (init?.method ?? 'GET').toUpperCase() === 'GET' && p.startsWith('/assets?') ? makePngResponse('arch-demo.png') : new Response('{}', { status: 404 }),
      }, { path: notePath }, async ({ stageHost, topbarActionsSlot, setActive, unmount, harness }) => {
        await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
        assert.equal(stageHost.querySelector('img.test-resolved-md-img')?.getAttribute('src'), 'blob:keepalive-asset-1')
        assert.deepEqual([harness.logs.fetches.length, created.length, revoked.length], [1, 1, 0])
        await setActive(false); assert.equal(revoked.length, 0)
        await setActive(true); await waitForCondition(() => stageHost.querySelector('img.test-resolved-md-img') !== null)
        assert.equal(stageHost.querySelector('img.test-resolved-md-img')?.getAttribute('src'), 'blob:keepalive-asset-1')
        assert.deepEqual([harness.logs.fetches.length, created.length, revoked.length], [1, 1, 0])
        await actClick(buttonByText(topbarActionsSlot, 'Edit')); await waitForProseMirror(stageHost); assert.deepEqual([c.mounts, c.destroys], [1, 0])
        await setWysiwygBody(stageHost, `${imageContent}

Unsaved draft`)
        await setActive(false); assert.deepEqual([c.destroys, revoked.length], [0, 0])
        const unload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
        assert.equal(unload(), false)
        unmount(); assert.equal(c.destroys, 1); assert.deepEqual(revoked, ['blob:keepalive-asset-1'])
        assert.equal(unload(), true)
      })
    })
  })

  test('title rename replaces the workspace tab in place and surfaces an already-existing filename inline', async () => {
    const mem = createNotesMemoryActions({
      onAction: (id, input) => { if (id === 'rename' && String(input['title'] ?? '') === 'Linked Guide') throw Object.assign(new Error('already exists'), { code: 'already_exists', status: 409 }); return undefined },
    })
    await withNotesHost({ locale: 'en', autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }), onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ host, pane, getParams, harness }) => {
      const stageHost = pane()
      await actClick(buttonByText(stageHost, 'Edit')); await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector<HTMLTextAreaElement>('textarea.notes-wysiwyg-title-input')!
      await actType(titleInput, 'Linked Guide'); await actKey(titleInput, 'Enter'); await settle()
      assert.ok(harness.logs.openScreens.length === 0 && (stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists') && titleInput.value === 'Linked Guide')
      await actType(titleInput, 'System Architecture'); await actKey(titleInput, 'Enter'); await settle()
      assert.deepEqual(harness.logs.openScreens, [{
        target: 'screen:builtin:notes/library?path=topics%2FSystem%20Architecture.md',
        options: { tabMode: 'pinned', history: 'replace', replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md' },
      }])
      assert.equal(getParams()['path'], 'topics/System Architecture.md')
      assert.ok(pane() === stageHost && titleInput.isConnected)
      await setWysiwygBody(pane(), 'Saved under the new tab key by its close guard.')
      await clickAndSettle(findTabItem(host, 'System Architecture').querySelector('.helmx-tab-strip-close'))
      assert.equal(mem.noteStore['topics/System Architecture.md']?.content, 'Saved under the new tab key by its close guard.')
    })
  })

  test('Move to creates the destination folder and replaces the workspace tab', async () => {
    const mem = createNotesMemoryActions({
      onAction: (id, input) => { if (id !== 'create_folder') return undefined; const p = String(input['path'] ?? ''); mem.indexData.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] }); return { path: p, created: true } },
    })
    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }), onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, harness }) => {
      await openDropdownMenu(topbarActionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Note actions"]')!)
      await clickMenuItemByText(stageHost, 'Move to...')
      await actClick(buttonByText(stageHost, 'New folder'))
      await actType(stageHost.querySelector<HTMLInputElement>('.helmx-modal input[placeholder="e.g. projects/alpha"]')!, 'projects/q4', { dispatchChange: true })
      await clickAndSettle(buttonByText(stageHost, 'Move'))
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'create_folder')?.input, { path: 'projects/q4' })
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, { path: 'topics/overview.md', newPath: 'projects/q4/overview.md' })
      assert.deepEqual(harness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=projects%2Fq4%2Foverview.md',
        options: { tabMode: 'pinned', history: 'replace', replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md' },
      })
    })
  })

  test('offers a Close tab action alongside Retry when reading a deleted or missing note fails', async () => {
    await withNotesMounted({ locale: 'en', observeHost: true, onAction: async (id) => { if (id === 'read') throw new Error('Note not found: topics/deleted.md'); return undefined } }, { path: 'topics/deleted.md' }, async ({ stageHost, harness }) => {
      await settle(); assert.ok(stageHost.textContent?.includes('Note not found: topics/deleted.md'))
      await actClick(buttonByText(stageHost, 'Close tab')); assert.equal(harness.logs.closeTabCalls.length, 1)
    })
  })

  test('typing during rename preserves the draft and Ask AI uses the saved final path', async () => {
    let renameGate: ReturnType<typeof createDeferred<void>> | null = null
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-md-race',
      onAction: async (id, input, store) => {
        if (id !== 'rename') return undefined
        if (renameGate) { const g = renameGate; renameGate = null; await g.promise }
        const oldPath = String(input['path'] ?? '')
        const title = String(input['title'] ?? '').trim()
        const dir = oldPath.includes('/') ? `${oldPath.slice(0, oldPath.lastIndexOf('/'))}/` : ''
        const newPath = `${dir}${title}.md`
        const prev = store[oldPath]!
        delete store[oldPath]
        store[newPath] = { ...prev, path: newPath, title }
        return { oldPath, path: newPath, title, updatedLinks: [], sha256: prev.sha256, modifiedAt: MODIFIED_OVERVIEW_MS + 2000, size: prev.content.length }
      },
    })

    // 1. Keep the title rename pending while typing in the body.
    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }), onAction: (id, input) => {
      if (id === 'save') throw new Error('The source frame cannot persist the carried draft')
      return mem.onAction(id, input)
    } }, { path: 'topics/overview.md' }, async ({ stageHost, topbarActionsSlot, harness }) => {
      await actClick(buttonByText(topbarActionsSlot, 'Edit')); const pm1 = await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector<HTMLTextAreaElement>('textarea.notes-wysiwyg-title-input')!
      const gate = createDeferred<void>(); renameGate = gate
      await actType(titleInput, 'Chrome Repro Note')
      await act(async () => { titleInput.focus(); pm1.focus() })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'rename').length === 1)

      await setWysiwygBody(stageHost, '# Chrome Repro Note\n\nMust survive multiDoc tab replacement.')
      await act(async () => gate.resolve())
      await waitForCondition(() => harness.logs.openScreens.length === 1)
      assert.deepEqual(harness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=topics%2FChrome%20Repro%20Note.md',
        options: { tabMode: 'pinned', history: 'replace', replaceTarget: 'screen:builtin:notes/library?path=topics%2Foverview.md' },
      })
      // In-place live editor stayed mounted and focus remained in body (did NOT jump back to title input).
      assert.ok(document.activeElement === pm1 && document.activeElement !== titleInput)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save' && a.input['path'] === 'topics/overview.md').length, 0)
    })

    assert.equal(mem.noteStore['topics/Chrome Repro Note.md']?.content, SAMPLE_NOTES['topics/overview.md']!.content)

    // A cold replacement under StrictMode keeps the carried draft and the body focus policy.
    await withNotesMounted({ locale: 'en', observeHost: true, strictMode: true, wrapInActivity: true, autoSaveDelayMs: 25, metaRev: 1, editorLoader: createDomWysiwygLoader({ mounts: 0, destroys: 0 }), onAction: mem.onAction }, { path: 'topics/Chrome Repro Note.md' }, async ({ stageHost, topbarActionsSlot, harness }) => {
      assert.ok(buttonByText(topbarActionsSlot, 'Done') !== null)
      assert.equal(harness.logs.actions.filter(({ actionId }) => actionId === 'read').length, 0)
      const pm = await waitForProseMirror(stageHost)
      const replacementTitle = stageHost.querySelector<HTMLTextAreaElement>('textarea.notes-wysiwyg-title-input')!
      assert.ok(document.activeElement !== replacementTitle, 'cold-mounted replacement tab after blur rename must not steal focus back to title')
      assert.equal(pm.getAttribute('data-markdown'), '# Chrome Repro Note\n\nMust survive multiDoc tab replacement.')
      await waitForCondition(() => harness.logs.actions.some(({ actionId, input }) => actionId === 'save' && input['path'] === 'topics/Chrome Repro Note.md'))
      await waitForCondition(() => mem.noteStore['topics/Chrome Repro Note.md']?.content.includes('Must survive multiDoc tab replacement.') === true)

      // 2. Edit title (blur rename held) + type + select + click Ask AI -> flushes body to final path, replaces tab into reading mode, opens @notes standby with final path#L3
      const titleInput = stageHost.querySelector<HTMLTextAreaElement>('textarea.notes-wysiwyg-title-input')!
      const gate2 = createDeferred<void>(); renameGate = gate2
      await actType(titleInput, 'MultiDoc Ask Final')
      await act(async () => { titleInput.focus(); pm.focus() })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'rename').length === 1)

      await setWysiwygBody(stageHost, '# MultiDoc Ask Final\n\nHandoff line in renamed multiDoc tab.')
      const tn = pm.querySelector('p')!.firstChild!
      const idx = (tn.textContent ?? '').indexOf('Handoff line in renamed multiDoc tab.')
      await act(async () => {
        const r = document.createRange(); r.setStart(tn, idx); r.setEnd(tn, idx + 'Handoff line in renamed multiDoc tab.'.length)
        const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      await actClick(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))

      await act(async () => gate2.resolve())
      await waitForCondition(() => harness.logs.standbyCalls.length === 1)
      assert.equal(mem.noteStore['topics/MultiDoc Ask Final.md']?.content, '# MultiDoc Ask Final\n\nHandoff line in renamed multiDoc tab.')
      assert.deepEqual(harness.logs.openScreens[0], {
        target: 'screen:builtin:notes/library?path=topics%2FMultiDoc%20Ask%20Final.md',
        options: { tabMode: 'pinned', history: 'replace', replaceTarget: 'screen:builtin:notes/library?path=topics%2FChrome%20Repro%20Note.md' },
      })
      assert.deepEqual(harness.logs.standbyCalls[0], {
        profileId: 'notes',
        options: {
          split: true,
          references: [{
            provider: 'builtin:notes',
            id: 'topics/MultiDoc Ask Final.md#L3',
            label: 'MultiDoc Ask Final (L3)',
            hint: 'topics/MultiDoc Ask Final.md#L3',
            icon: 'file-text',
            target: 'screen:builtin:notes/library?path=topics%2FMultiDoc%20Ask%20Final.md&anchor=L3',
          }],
        },
      })
    })

    // Mounting the final replaced tab lands cleanly in reading mode with saved content
    await withNotesMounted({ locale: 'en', observeHost: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, { path: 'topics/MultiDoc Ask Final.md' }, async ({ stageHost, topbarActionsSlot }) => {
      assert.ok(buttonByText(topbarActionsSlot, 'Edit') !== null && stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.ok((stageHost.textContent ?? '').includes('Handoff line in renamed multiDoc tab.'))

    })
  })
})
