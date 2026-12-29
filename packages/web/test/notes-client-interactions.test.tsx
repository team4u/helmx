/**
 * `builtin:notes` client DOM tests — stream, sidebar portal, multi-note tabs, reader/editor, attachments, search, refresh, and SSR.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test, vi } from 'vitest'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { PluginClientContext, PluginClientHostContext } from '@helmx/plugin-client'
import { deferred } from '@helmx/test-kit'
import {
  CAPTURED_IDEA_ISO, EMOJI_RE, MODIFIED_IDEA_MS, MODIFIED_LINKED_MS, MODIFIED_OVERVIEW_MS,
  SAMPLE_INDEX, SAMPLE_NOTES, actClick, actKey, actType, activeSurface, buttonByText,
  clickMenuItemByText, clickTabMenuItem, createDomWysiwygLoader, createNotesClient,
  createNotesMemoryActions, e, enterEdit, expandSidebarDir, findByText, findCard, findCardMain,
  findSidebarFile, findTabItem, findTabTrigger, flushAct, flushMacrotask, formatExpectedLocalMinute,
  formatExpectedShortDate, getNotesComponents, getWysiwygBody, makeNoteFixture, makeNotesConv,
  makeNotesIndex, makePngResponse, makeUploadResponse, makeVault, mockMatchMedia, noteLineMeta,
  openDropdownMenu, queryTabMenuBtn, setWysiwygBody, settle, setupNotesTestSuite, toggleBoldViaSelectionBar, uploadFileInput,
  waitForCondition, withBlobUrlMock, withMockClipboard, withNotesHost, withNotesMounted,
} from './helpers/notes-client-harness.js'

describe('notes-client-interactions', () => {
  setupNotesTestSuite()

  test('Unified stream: zero Emoji/native controls/nested buttons/ScreenToolbar/MasterDetail, on-demand TabStrip, compact dates, and relative folder hide', async () => {
    const mem = createNotesMemoryActions()
    await withNotesMounted({ locale: 'en', hostedSidebar: true, conversations: [], metaRev: 1,
      onAction: (id, input) => id === 'list' ? { conversations: [] } : mem.onAction(id, input) }, {}, async ({ host, stageHost, sidebarSlot, getParams, harness }) => {
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)
      for (const sel of ['select', 'input[type="search"]', 'button button', '.screen-toolbar', '.helmx-master-detail']) assert.equal(host.querySelectorAll(sel).length, 0)
      assert.ok(sidebarSlot?.querySelector('.notes-sidebar-inner') !== null && sidebarSlot?.querySelector('.notes-sidebar-heading-row button[aria-label="Refresh"]') !== null)
      for (const sel of ['.notes-folders-popover-trigger', '.notes-tabstrip', '.notes-tag-bar']) assert.ok(stageHost.querySelector(sel) === null)

      const assistantBtn = buttonByText(host, 'Assistant')
      assert.equal(assistantBtn.getAttribute('aria-label'), 'Open Notes Assistant')
      await actClick(assistantBtn); assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])
      assert.deepEqual([...stageHost.querySelectorAll('.notes-card-title')].map((el) => el.textContent), ['Vault Overview', 'Quick Architecture Idea', 'Linked Guide', 'Reading Clipping'])

      const ideaCard = findCard(stageHost, 'Quick Architecture Idea')
      const timeEl = ideaCard.querySelector<HTMLElement>('.notes-card-time')!
      assert.ok(timeEl.textContent === formatExpectedShortDate(MODIFIED_IDEA_MS) && timeEl.getAttribute('title') === formatExpectedLocalMinute(MODIFIED_IDEA_MS) && timeEl.textContent !== formatExpectedShortDate(Date.parse(CAPTURED_IDEA_ISO)))

      const folderBadge = ideaCard.querySelector<HTMLButtonElement>('.notes-card-folder')!
      assert.equal(folderBadge.textContent?.trim(), 'inbox/2026-04')
      await actClick(folderBadge); await flushAct(1)
      assert.ok(getParams()['folder'] === 'inbox/2026-04' && harness.logs.paramUpdates.at(-1)?.push === undefined && stageHost.querySelector('.notes-tabstrip') === null && stageHost.querySelectorAll('.notes-card-folder').length === 0 && stageHost.querySelectorAll('.notes-card').length === 2)

      await actClick(stageHost.querySelector('.notes-stream-breadcrumb .notes-breadcrumb-btn')); await flushAct(1)
      assert.ok(getParams()['folder'] === undefined && stageHost.querySelectorAll('.notes-card').length === 4)
    })
  })

  test('Touch link preview reads the whole note, preserves navigation, and resolves links and images from the target directory', async () => {
    const sourcePath = 'inbox/2026/source.md'
    const targetPath = 'topics/preview.md'
    const linkedPath = 'topics/linked.md'
    const title = 'Preview title that should stay on one line'
    const content = `## Start\n\n${'Long paragraph for preview. '.repeat(120)}\n\n${'Another paragraph.\n\n'.repeat(20)}## Last chapter\n\n![Local diagram](../assets/local.png)\n\n[Open linked note](./linked.md)\n\nEnd of the note.`
    const mem = createNotesMemoryActions({
      notes: {
        [sourcePath]: makeNoteFixture(sourcePath, 'Source', 'Read [Preview](../../topics/preview.md#last-chapter) or [Missing](./missing.md).'),
        [targetPath]: makeNoteFixture(targetPath, title, content),
        [linkedPath]: makeNoteFixture(linkedPath, 'Linked', 'Linked note body.'),
      },
      onAction: (id, input) => {
        if (id === 'read' && input['path'] === 'inbox/2026/missing.md') {
          throw Object.assign(new Error('Not found on disk'), { code: 'not_found', details: { path: input['path'] } })
        }
      },
    })
    await withBlobUrlMock('preview-asset', async ({ created }) => {
      await withNotesMounted({ locale: 'en', onAction: mem.onAction, onFetchRoute: async (path) => {
        assert.equal(new URL(path, 'http://localhost').searchParams.get('path'), 'assets/local.png')
        return makePngResponse('local.png')
      } }, { path: sourcePath }, async ({ stageHost, getParams, harness }) => {
        const missing = [...stageHost.querySelectorAll('.notes-markdown-body a')].find((el) => el.textContent === 'Missing')!
        await act(async () => missing.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })))
        await actClick(missing)
        assert.ok(document.querySelector('.notes-link-preview-sheet') === null && getParams()['path'] === sourcePath)
        assert.deepEqual(harness.logs.notices, [{ message: 'File not found: inbox/2026/missing.md', tone: 'error' }])
        const sourceLink = stageHost.querySelector('.notes-markdown-body a')!
        await act(async () => sourceLink.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })))
        await actClick(sourceLink)
        const preview = document.querySelector('.notes-link-preview-sheet')!
        const prose = preview.querySelector('.notes-markdown-body')!
        assert.ok(prose.textContent?.includes('End of the note.') && prose.textContent?.includes('Long paragraph for preview.'))
        assert.equal(preview.querySelector(`[title="${title}"]`)?.textContent, title)
        assert.ok(preview.querySelector('[aria-label="Document outline"]') !== null)
        assert.ok(preview.querySelector('img[alt="Local diagram"]') !== null && created.length === 1)
        assert.equal(getParams()['path'], sourcePath)

        await actClick(prose.querySelector('a[href="./linked.md"]'))
        assert.ok(document.querySelector('.notes-link-preview-sheet') === null)
        assert.equal(getParams()['path'], linkedPath)
        for (const path of [targetPath, linkedPath]) {
          assert.equal(harness.calls('read', path).length, 1)
        }
      })
    })
  })

  test('Screen sidebar Portal takeover: collapsed-by-default tree, iconless file rows, data-sidebar-nav-close mobile gating, roving arrow nav, and split-pane Folders Popover fallback', async () => {
    const mem = createNotesMemoryActions()
    let primaryLogs!: ReturnType<typeof createNotesClient>['logs']
    await withNotesMounted({ locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: mem.onAction }, {}, async ({ sidebarSlot, getParams, harness }) => {
      primaryLogs = harness.logs
      assert.ok(sidebarSlot !== null && harness.logs.sidebarClaims.some((c) => c.claimed && c.label === '笔记库') && sidebarSlot.querySelectorAll('button button').length === 0)
      assert.ok(sidebarSlot.querySelector<HTMLInputElement>('input[type="text"]')!.placeholder === '筛选当前笔记库...' && sidebarSlot.querySelector('.notes-all-notes-btn')?.getAttribute('data-sidebar-nav-close') === 'true')

      const topicsRow = [...sidebarSlot.querySelectorAll('.notes-tree-dir-row')].find((r) => (r.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics')!
      const chevron = topicsRow.querySelector<HTMLButtonElement>('.notes-tree-chevron')!
      const dirBtn = topicsRow.querySelector<HTMLButtonElement>('.notes-tree-dir-btn')!
      assert.ok(chevron.getAttribute('data-sidebar-nav-close') === null && dirBtn.getAttribute('data-sidebar-nav-close') === 'true' && chevron.getAttribute('aria-expanded') === 'false' && sidebarSlot.querySelectorAll('.notes-tree-file').length === 0)

      const closes = harness.logs.mobileCloses
      await actClick(chevron); assert.ok(chevron.getAttribute('aria-expanded') === 'true' && harness.logs.mobileCloses === closes && getParams()['folder'] === undefined)
      await actClick(chevron); assert.ok(chevron.getAttribute('aria-expanded') === 'false' && harness.logs.mobileCloses === closes)
      await actClick(dirBtn); await flushAct(1)
      assert.ok(getParams()['folder'] === 'topics' && chevron.getAttribute('aria-expanded') === 'true' && harness.logs.mobileCloses === closes + 1)

      const fileBtn = sidebarSlot.querySelector<HTMLButtonElement>('.notes-tree-file')!
      assert.ok(fileBtn.getAttribute('data-sidebar-nav-close') === 'true' && fileBtn.querySelector('svg') === null)

      const navItems = [...sidebarSlot.querySelectorAll<HTMLElement>('.notes-nav-item')]
      assert.ok(navItems.length >= 3); navItems[0]!.focus()
      await actKey(navItems[0]!, 'ArrowDown'); assert.ok(document.activeElement === navItems[1])
      await actKey(navItems[1]!, 'ArrowUp'); assert.ok(document.activeElement === navItems[0])
    })
    assert.equal(primaryLogs.sidebarClaims.at(-1)?.claimed, false)

    let splitLogs!: ReturnType<typeof createNotesClient>['logs']
    await withNotesMounted({ locale: 'zh-CN', isSplit: true, hostedSidebar: false, onAction: mem.onAction }, {}, async ({ stageHost, getParams, harness }) => {
      splitLogs = harness.logs
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null && stageHost.querySelector('.notes-sidebar-inner') === null)
      await actClick(stageHost.querySelector('.notes-stream-header .notes-folders-popover-trigger')); await flushAct(1)
      const popSidebar = stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner')!; assert.ok(popSidebar !== null)
      await actClick(popSidebar.querySelector('.notes-tree-chevron'))
      assert.ok(stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner') !== null)
      await actClick(findByText(popSidebar, '.notes-tree-dir-btn', 'topics')); await flushAct(1)
      assert.ok(getParams()['folder'] === 'topics' && stageHost.querySelector('.notes-folders-popover') === null)
      await actClick(stageHost.querySelector('.notes-card-main'))
      // Split list opens each note as its own right-stage tab instead of an inner tab.
      assert.ok(harness.logs.splitScreens.at(-1)?.includes('screen:builtin:notes/library?path=')
        && stageHost.querySelector('.notes-tabstrip') === null && stageHost.querySelector('.notes-doc-list-btn') !== null)
    })
    assert.ok(splitLogs.splitScreens.length > 0)
  })

  test('workspace tabs keep a dirty editor and its undo history alive, then run the host close guard', async () => {
    const editor = { mounts: 0, destroys: 0 }
    const mem = createNotesMemoryActions({ beforeSave: () => { throw new Error('offline') } })
    await withNotesHost({ autoSaveDelayMs: 60_000, editorLoader: createDomWysiwygLoader(editor), onAction: mem.onAction }, {}, async ({ host, pane, getParams, openNote }) => {
      await actClick(findCardMain(pane(), 'Vault Overview'))
      assert.equal(getParams()['path'], 'topics/overview.md')
      const overviewTab = () => findTabItem(host, 'Vault Overview')
      assert.ok(!overviewTab().classList.contains('is-preview'))
      await enterEdit(pane())
      await toggleBoldViaSelectionBar(pane())
      assert.ok(overviewTab().classList.contains('is-dirty'))

      await openNote('topics/linked.md')
      assert.equal(editor.destroys, 0)
      const unload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(unload)
      assert.equal(unload.defaultPrevented, true)
      await actClick(findTabTrigger(host, 'Vault Overview'))
      assert.equal(editor.mounts, 1)
      await actClick(pane().querySelector('button[aria-label="Undo"]'))
      assert.ok(!overviewTab().classList.contains('is-dirty'))
      await actClick(pane().querySelector('button[aria-label="Redo"]'))
      assert.ok(overviewTab().classList.contains('is-dirty'))

      await actClick(overviewTab().querySelector('.helmx-tab-strip-close'))
      await actClick(buttonByText(pane(), 'Keep editing'))
      assert.equal(editor.destroys, 0)
      await actClick(overviewTab().querySelector('.helmx-tab-strip-close'))
      await actClick(buttonByText(pane(), 'Discard changes'))
      assert.equal(editor.destroys, 1)
      assert.equal(getParams()['path'], 'topics/linked.md')
    })
  })

  test('Incremental rendering: renders 30 cards initially, auto-loads via IntersectionObserver, and loads remaining batches on Show more', async () => {
    const bigIndex = makeNotesIndex('/tmp-vault/notes', Array.from({ length: 95 }, (_, idx) => ({
      path: `inbox/2026-04/note-${String(idx + 1).padStart(3, '0')}.md`, title: `Bulk Note ${idx + 1}`,
      excerpt: `Excerpt for bulk note ${idx + 1}`, tags: ['bulk'], modifiedAt: 1776000000000 - idx * 60_000, size: 64, folder: 'inbox/2026-04',
    })), [{ tag: 'bulk', count: 95 }])
    const cbs: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = []
    const prevObs = globalThis.IntersectionObserver
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class { constructor(cb: (e: Array<{ isIntersecting: boolean }>) => void) { cbs.push(cb) } observe() {} unobserve() {} disconnect() {} }
    try {
      await withNotesMounted({ locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: (id) => (id === 'index' ? bigIndex : {}) }, {}, async ({ stageHost }) => {
        assert.ok(stageHost.querySelectorAll('.notes-card').length === 30 && cbs.length >= 1)
        await act(async () => cbs.at(-1)!([{ isIntersecting: true }])); assert.equal(stageHost.querySelectorAll('.notes-card').length, 60)
        await actClick(buttonByText(stageHost, '显示更多 (剩余 35 条)')); assert.equal(stageHost.querySelectorAll('.notes-card').length, 90)
        await actClick(buttonByText(stageHost, '显示更多 (剩余 5 条)')); assert.ok(stageHost.querySelectorAll('.notes-card').length === 95 && stageHost.querySelector('.notes-stream-more') === null)
      })
    } finally { ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevObs }
  })

  test('Reader & Editor: minimal paper header, pure Markdown body rendering, ... note menu (copy path/reload/delete), CAS save & 409 conflict', async () => {
    let failConflictOnce = true
    const mem = createNotesMemoryActions({
      onAction: (id, input, store) => {
        if (id === 'read') { const p = String(input['path'] ?? ''); if (!store[p]) throw new Error(`not found: ${p}`); return structuredClone(store[p]) }
        if (id === 'delete') { const p = String(input['path'] ?? ''); delete store[p]; mem.indexData.notes = mem.indexData.notes.filter((n) => n.path !== p); return { path: p, deleted: true } }
        return undefined
      },
      beforeSave: () => { if (failConflictOnce) { failConflictOnce = false; throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 }) } },
    })

    await withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction }, {}, async ({ stageHost, getParams, harness }) => {
      await actClick(findCardMain(stageHost, 'Vault Overview'))
      assert.ok(getParams()['path'] === 'topics/overview.md' && harness.logs.openScreens.at(-1)?.options?.history === 'push')
      for (const sel of ['.notes-reader-head', '.helmx-mono-id', '.notes-doc-header-controls', '.notes-doc-menu-trigger']) assert.ok(stageHost.querySelector(sel) === null)

      assert.ok(stageHost.querySelector('.helmx-tab-strip-trailing') === null)
      const headerActions = stageHost.querySelector('.screen-header .stack-row')!
      assert.ok((headerActions.textContent ?? '').includes('Edit') && headerActions.querySelector('.pane-action-label')?.textContent?.includes('Edit') && headerActions.querySelector('button[aria-label="Copy full note"]') === null && !(headerActions.textContent ?? '').includes('Ask AI') && !(headerActions.textContent ?? '').includes('Delete'))
      assert.ok(stageHost.querySelector('h1.notes-doc-title')?.textContent?.includes('Vault Overview'))

      const mdBody = stageHost.querySelector<HTMLElement>('.notes-markdown-body')!
      assert.ok((mdBody.textContent ?? '').includes('# Vault Overview') && (mdBody.textContent ?? '').includes('See Linked Guide'))

      await withMockClipboard(async (clip) => {
        await openDropdownMenu(queryTabMenuBtn(stageHost))
        const items = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        const joined = items.join(' | ')
        assert.ok((items[0] ?? '').includes('Ask AI') && !joined.includes('Copy raw source'))
        for (const item of ['Version History', 'Copy full note', 'Copy path', 'Reload from disk', 'Delete']) assert.ok(joined.includes(item))

        await clickMenuItemByText(document.body, 'Copy full note'); await settle()
        assert.ok(clip.copied.length === 1 && clip.copied[0]!.includes('# Vault Overview') && harness.logs.notices.some((n) => n.tone === 'success' && n.message.includes('Copied note content')))
        await clickTabMenuItem(stageHost, 'Copy path'); await settle()
        assert.ok(clip.copied[1] === 'topics/overview.md' && harness.logs.notices.some((n) => n.tone === 'success' && n.message.includes('Copied path')))
        await clickTabMenuItem(stageHost, 'Reload from disk'); await settle()
      })

      await act(async () => mdBody.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))); await flushAct(2)
      assert.ok(stageHost.querySelector('.notes-editor-wrap') === null)
      await actClick([...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md'))
      assert.ok(getParams()['path'] === 'topics/linked.md' && harness.logs.openScreens.at(-1)?.options?.history === 'push')

      await clickTabMenuItem(stageHost, 'All Notes'); await settle()
      assert.equal(getParams()['path'], undefined)

      await actClick(findCardMain(stageHost, 'Quick Architecture Idea'))
      const surface = activeSurface(stageHost)
      assert.ok((surface.querySelector('.notes-reader-meta')?.textContent ?? '').includes(formatExpectedShortDate(MODIFIED_IDEA_MS)))
      assert.ok((surface.querySelector('.notes-reader-time')?.getAttribute('title') ?? '').includes(formatExpectedLocalMinute(MODIFIED_IDEA_MS)))
      assert.ok((stageHost.textContent ?? '').includes('Original spoken ramble verbatim.'))

      const pm = await enterEdit(stageHost)
      assert.ok(stageHost.querySelector('.helmx-md-toolbar-mode') === null && stageHost.querySelector('.notes-autosave-status') === null && !buttonByText(stageHost, 'Done').disabled)
      await setWysiwygBody(stageHost, '# Updated Architecture Idea\n\nEdited body.')
      await actKey(pm, 's', { ctrlKey: true }); await settle()
      assert.ok((stageHost.textContent ?? '').includes('Modified on disk') && (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Conflict'))

      await actClick(buttonByText(stageHost, 'Done'))
      const saveCalls = harness.calls('save')
      assert.ok(saveCalls.length === 2 && saveCalls[1]!.input['expectedSha256'] === 'sha-idea-1')

      await clickTabMenuItem(stageHost, 'Delete')
      assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      await actClick([...stageHost.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete').at(-1))
      assert.ok(harness.calls('delete').length === 1 && getParams()['path'] === undefined)
    })
  })

  test('conflict comparison keeps the draft and uses the reviewed disk revision when overwriting', async () => {
    const path = 'topics/overview.md'
    let diskRevision = 'sha-remote-1'
    const mem = createNotesMemoryActions({
      beforeSave: (input, notes) => {
        if (input['expectedSha256'] === diskRevision) return
        const content = 'Updated by another writer.'
        notes[path] = { ...notes[path]!, content, sha256: diskRevision, ...noteLineMeta(content) }
        throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
      },
    })
    await withNotesMounted({ locale: 'en', autoSaveDelayMs: 60_000, onAction: mem.onAction }, { path }, async ({ stageHost, harness }) => {
      const pm = await enterEdit(stageHost)
      await setWysiwygBody(stageHost, 'My draft stays here.')
      await actKey(pm, 's', { ctrlKey: true })
      await waitForCondition(() => buttonByText(stageHost, 'Compare changes') !== null)
      await actClick(buttonByText(stageHost, 'Compare changes'))
      await waitForCondition(() => document.body.querySelector('[role="dialog"]')?.textContent?.includes('Updated by another writer.') === true)
      const dialog = document.body.querySelector('[role="dialog"]')!
      diskRevision = 'sha-remote-2'
      await actClick(buttonByText(dialog, 'Overwrite with my changes'))
      await waitForCondition(() => harness.calls('save').length === 2)
      const attempted = harness.calls('save').at(-1)
      assert.equal(attempted?.input['expectedSha256'], 'sha-remote-1')
      assert.ok(getWysiwygBody(stageHost).includes('My draft stays here.'))
      assert.equal(mem.noteStore[path]?.sha256, 'sha-remote-2')
    })
  })

  test('Client Attachments: reading resolveImage + strict assets/ boundary + non-.md download interception + Attachments strip + WYSIWYG toolbar/paste/drop upload + error handling + unmount revoke', async () => {
    const clickedDownloads: Array<{ href: string; download: string }> = []
    const origAnchorClick = window.HTMLAnchorElement.prototype.click
    window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { if (this.hasAttribute('download')) { clickedDownloads.push({ href: this.href, download: this.download }); return }; origAnchorClick.call(this) }
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const content = '---\ntitle: "Attachment Showcase"\ntags: ["arch"]\n---\n\nDiagram: ![Architecture](../../assets/2026-12/arch.png)\nOutside: ![Secret](../other/secret.png)\nDoc: [Design Spec](../../assets/2026-12/spec.pdf)'
    const mem = createNotesMemoryActions()
    mem.noteStore[notePath] = { ...mem.noteStore[notePath]!, content, ...noteLineMeta(content), title: 'Attachment Showcase' }
    let failNextUpload = false; let uploadSeq = 0

    try {
      await withBlobUrlMock('notes-test', async ({ revoked }) => {
        await withNotesMounted({
          locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction,
          onFetchRoute: async (routePath, init) => {
            const method = (init?.method ?? 'GET').toUpperCase()
            if (method === 'GET' && routePath.startsWith('/assets?')) {
              const url = new URL(routePath, 'http://localhost'); const p = url.searchParams.get('path') ?? ''
              if (p === 'assets/2026-12/arch.png') return makePngResponse('arch.png', url.searchParams.get('download') === '1')
              if (p === 'assets/2026-12/spec.pdf') return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="spec.pdf"' } })
              return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 })
            }
            if (method === 'POST' && routePath.startsWith('/assets?')) {
              if (failNextUpload) { failNextUpload = false; return new Response(JSON.stringify({ error: { code: 'notes_asset_too_large', message: 'Asset exceeds 20 MiB limit' } }), { status: 413, headers: { 'content-type': 'application/json' } }) }
              uploadSeq += 1
              const name = new URL(routePath, 'http://localhost').searchParams.get('name') ?? `upload-${uploadSeq}.bin`
              return makeUploadResponse(`assets/2026-12/20261203-12000${uploadSeq}-${name}`, name, '../../', uploadSeq)
            }
            return new Response('{}', { status: 404 })
          },
        }, { path: notePath }, async ({ stageHost, harness }) => {
          await settle()
          const img = stageHost.querySelector<HTMLImageElement>('img.test-resolved-md-img')!
          assert.ok(img.getAttribute('src') === 'blob:notes-test-1' && img.getAttribute('alt') === 'Architecture' && stageHost.querySelector('[data-unresolved-src="../other/secret.png"]') !== null && !harness.logs.fetches.some((f) => f.path.includes('secret.png')))

          await actClick([...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === '../../assets/2026-12/spec.pdf'))
          assert.ok(harness.logs.fetches.some((f) => f.method === 'GET' && f.path === '/assets?path=assets%2F2026-12%2Fspec.pdf&download=1') && clickedDownloads[0]!.download === 'spec.pdf')

          const strip = stageHost.querySelector('.notes-attachments-strip')!
          assert.ok((strip.textContent ?? '').includes('arch.png') && (strip.textContent ?? '').includes('spec.pdf'))
          await actClick(strip.querySelector('button')); assert.equal(clickedDownloads.length, 2)

          const archCount = harness.logs.fetches.filter((f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png').length
          await enterEdit(stageHost); await settle()
          assert.ok(!revoked.includes('blob:notes-test-1') && harness.logs.fetches.filter((f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png').length === archCount && stageHost.querySelector('.helmx-md-host img.helmx-md-image')?.getAttribute('src') === 'blob:notes-test-1')

          assert.ok(stageHost.querySelector('button[aria-label="Upload attachment"]') !== null)
          await uploadFileInput(stageHost, 'diagram.png')
          assert.ok(harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=diagram.png') && f.path.includes('notePath=')))

          const wysiwygRoot = stageHost.querySelector<HTMLElement>('.notes-wysiwyg-root')!
          const dispatchTransfer = async (type: 'paste' | 'drop', prop: 'clipboardData' | 'dataTransfer', file: File) => {
            await act(async () => wysiwygRoot.dispatchEvent(Object.defineProperty(new Event(type, { bubbles: true, cancelable: true }), prop, { value: { files: [file], items: [], types: ['Files'] } })))
            await settle()
          }
          await dispatchTransfer('paste', 'clipboardData', new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'pasted.png', { type: 'image/png' }))
          await dispatchTransfer('drop', 'dataTransfer', new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'manual.pdf', { type: 'application/pdf' }))
          assert.ok(harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=pasted.png')) && harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=manual.pdf')))

          const liveMd = getWysiwygBody(stageHost)
          for (const exp of ['![diagram.png](../../assets/2026-12/20261203-120001-diagram.png)', '![pasted.png](../../assets/2026-12/20261203-120002-pasted.png)', '[manual.pdf](../../assets/2026-12/20261203-120003-manual.pdf)']) assert.ok(liveMd.includes(exp))
          assert.equal(liveMd.includes('blob:'), false)

          failNextUpload = true
          await dispatchTransfer('drop', 'dataTransfer', new File([new Uint8Array([1, 2, 3])], 'too-big.png', { type: 'image/png' }))
          assert.ok(getWysiwygBody(stageHost) === liveMd && harness.logs.notices.some((n) => n.tone === 'error' && n.message.includes('20 MiB')))
        })
        assert.ok(revoked.includes('blob:notes-test-1'))
      })
    } finally { window.HTMLAnchorElement.prototype.click = origAnchorClick }
  })

  test('Sidebar search keeps the document open and the library offers cross-folder rescue', async () => {
    const mem = createNotesMemoryActions()
    await withNotesMounted({ locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: mem.onAction }, { folder: 'topics', path: 'topics/overview.md' }, async ({ stageHost, sidebarSlot, getParams }) => {
      const searchInput = sidebarSlot!.querySelector<HTMLInputElement>('input[type="text"]')!
      await actClick(buttonByText(stageHost, '编辑')); await actType(searchInput, 'Architecture')
      assert.equal(getParams()['path'], 'topics/overview.md')
      await actClick(buttonByText(stageHost, '完成')); await actType(searchInput, ''); await actType(searchInput, 'Architecture'); await flushAct(1)
      assert.equal(getParams()['path'], 'topics/overview.md')
      await actType(searchInput, '')
      await actClick(findByText(sidebarSlot!, '.notes-tree-dir-btn', 'topics'))
      await actType(searchInput, 'Architecture')
      assert.ok(getParams()['path'] === undefined && stageHost.querySelectorAll('.notes-card').length === 0)
      await actClick(buttonByText(stageHost, '在全部笔记中查看 1 条匹配')); await flushAct(1)
      assert.ok(getParams()['folder'] === undefined && searchInput.value === 'Architecture' && stageHost.querySelectorAll('.notes-card').length === 1 && (stageHost.querySelector('.notes-card-title')?.textContent ?? '').includes('Quick Architecture Idea'))
    })
  })

  test('vault watch authenticates, scopes changes, keeps missing files readable and reconciles on wake', async () => {
    const path = 'topics/overview.md'
    let missing = false
    const saveStarted = deferred<void>()
    const allowSave = deferred<void>()
    const mem = createNotesMemoryActions({ beforeSave: async () => {
      saveStarted.resolve()
      await allowSave.promise
    }, onAction(id) {
      if (id === 'read' && missing) throw Object.assign(new Error('not_found'), { status: 404 })
    } })
    const sockets: Socket[] = []
    class Socket {
      onopen?: () => void
      onmessage?: (event: { data: string }) => void
      sent: unknown[] = []
      closed = false
      constructor(readonly url: string) { sockets.push(this) }
      send(data: string) { this.sent.push(JSON.parse(data)) }
      close() { this.closed = true }
      async frame(data: object) {
        await act(async () => this.onmessage?.({ data: JSON.stringify(data) }))
      }
    }
    const browser = (window as unknown as Window & { happyDOM: { setURL(url: string): void } }).happyDOM
    const originalUrl = window.location.href
    browser.setURL('https://example.test/')
    vi.stubGlobal('WebSocket', Socket)
    const ticket = vi.fn(async () => ({ ticket: 'test-ticket', expiresAt: Date.now() + 5000 }))
    try {
      await withNotesMounted({ locale: 'en', observeHost: true, hostedSidebar: true, metaRev: 1, onAction: mem.onAction, requestChannelTicket: ticket }, { path }, async ({ harness, host, stageHost, setActive, sidebarSlot }) => {
        const { calls } = harness
        assert.deepEqual(ticket.mock.calls.at(-1), ['watch', { vault: 'default' }])
        const socket = sockets.at(-1)!
        assert.match(socket.url, /\/ws\/plugins\/builtin%3Anotes\/watch$/)
        socket.onopen!()
        assert.deepEqual(socket.sent, [{ type: 'auth', ticket: 'test-ticket' }])
        await socket.frame({ type: 'ok' })
        assert.equal(socket.closed, false)
        mem.noteStore[path] = makeNoteFixture(path, 'Vault Overview', 'Saved before coverage.', { sha256: 'live-0' })
        await socket.frame({ type: 'ready', mode: 'native' })
        assert.match(stageHost.textContent!, /Saved before coverage/)
        const count = calls('read').length
        const firstIndex = calls('index').length
        const peer = createNotesClient({ metaRev: 1, locale: 'en', observeHost: true, onAction: mem.onAction, requestChannelTicket: ticket })
        const second = await peer.mount({ path: 'topics/linked.md' })
        try {
          assert.equal(sockets.length, 1)
          const reads = () => peer.logs.actions.filter(a => a.actionId === 'read' && a.input['live'] === true).length
          const beforeChange = reads()
          await socket.frame({ type: 'changed', paths: ['topics/linked.md'], tree: true, overflow: false })
          assert.equal(reads(), beforeChange + 1)
          assert.equal(calls('index').length, firstIndex + 1)
          assert.equal(peer.logs.actions.filter((a) => a.actionId === 'index' && a.input['live'] === true).length, 0)
        } finally { second.unmount() }
        assert.equal(socket.closed, false)
        assert.equal(calls('index').at(-1)?.input['live'], true)
        const changed = { type: 'changed', paths: ['topics/other.md'], tree: false, overflow: false }
        await socket.frame(changed)
        assert.equal(calls('read').length, count)
        const indices = calls('index').length
        mem.noteStore[path] = makeNoteFixture(path, 'Vault Overview', 'Updated by watcher.', { sha256: 'live-1' })
        const reader = stageHost.querySelector<HTMLElement>('.notes-reader-body')!
        reader.scrollTop = 320
        await socket.frame({ ...changed, paths: ['topics'] })
        assert.equal(reader.scrollTop, 320)
        assert.equal(calls('index').length, indices)
        assert.equal(calls('read').at(-1)?.input['live'], true)
        assert.match(stageHost.textContent!, /Updated by watcher/)
        missing = true
        await socket.frame({ ...changed, paths: [path], tree: true })
        assert.equal(calls('index').length, indices + 1)
        assert.match(stageHost.textContent!, /moved or been deleted/)
        assert.match(stageHost.textContent!, /Updated by watcher/)
        assert.ok(buttonByText(stageHost, 'Copy full note'))
        missing = false
        await socket.frame({ ...changed, paths: [], overflow: true })
        assert.doesNotMatch(stageHost.textContent!, /moved or been deleted/)
        await actClick(sidebarSlot!.querySelector('.notes-sidebar-heading-row button[aria-label="Refresh"]'))
        assert.equal(calls('index').at(-1)?.input['live'], undefined)
        await setActive(false)
        assert.ok(socket.closed)
        await socket.frame({ ...changed, paths: [path] })
        assert.equal(calls('index').at(-1)?.input['live'], undefined)
        mem.noteStore[path] = makeNoteFixture(path, 'Vault Overview', 'Updated while hidden.', { sha256: 'live-2' })
        await setActive(true)
        const resumed = sockets.at(-1)!
        assert.notEqual(resumed, socket)
        await resumed.frame({ type: 'ready', mode: 'polling' })
        assert.match(stageHost.textContent!, /Updated while hidden/)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          await resumed.frame({ type: 'failed', code: 'offline', message: 'node unavailable' })
          assert.ok(resumed.closed)
          assert.match(stageHost.textContent!, /node unavailable/)
          assert.equal(sockets.length, 2)
          await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
          assert.equal(sockets.length, 3)
          mem.noteStore[path] = makeNoteFixture(path, 'Vault Overview', 'After reconnect.', { sha256: 'live-3' })
          await sockets[2]!.frame({ type: 'ready', mode: 'native' })
        } finally { vi.useRealTimers() }
        assert.match(stageHost.textContent!, /After reconnect/)
        assert.doesNotMatch(stageHost.textContent!, /node unavailable/)
        assert.equal(ticket.mock.calls.length, 3)

        const editor = await enterEdit(host)
        await setWysiwygBody(stageHost, 'Local body before write')
        await actKey(editor, 's', { ctrlKey: true })
        await saveStarted.promise
        const before = calls('read').length
        await sockets[2]!.frame({ ...changed, paths: [path] })
        assert.equal(calls('read').length, before)
        await act(async () => allowSave.resolve())
        await waitForCondition(() => calls('read').length === before + 1)
        assert.equal(calls('read').at(-1)?.input['live'], true)
        assert.doesNotMatch(stageHost.textContent!, /Modified on disk/)
        assert.match(getWysiwygBody(stageHost), /Local body before write/)
      })
    } finally { browser.setURL(originalUrl); vi.unstubAllGlobals() }
  })

  test('Live meta.rev auto-refresh & split CTA routing: refreshes clean reading/editing notes while preserving dirty draft & flagging external conflict', async () => {
    const notesConv = makeNotesConv(7, 'notes')
    let [serverBody, serverSha] = ['# Vault Overview\n\nInitial server body.', 'sha-overview-1']
    const mem = createNotesMemoryActions({
      onAction: (id, input) => id === 'read' && String(input['path'] ?? '') === 'topics/overview.md' ? { ...SAMPLE_NOTES['topics/overview.md']!, content: serverBody, sha256: serverSha, ...noteLineMeta(serverBody) } : undefined,
      onSave: (input) => { serverBody = String(input['content'] ?? ''); serverSha = 'sha-overview-saved'; return { path: String(input['path'] ?? ''), content: serverBody, sha256: serverSha, modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: serverBody.length } },
    })

    await withNotesMounted({ locale: 'en', isSplit: true, hostedSidebar: false, autoSaveDelayMs: 60_000, conversations: [notesConv], metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, updateMeta, harness }) => {
      // Split pane with a note open shows reader chrome; the Assistant CTA lives in the note actions menu.
      await openDropdownMenu(stageHost.querySelector<HTMLButtonElement>('.screen-header button[aria-label="Note actions"]')!)
      await clickMenuItemByText(stageHost, 'Open Notes Assistant')
      assert.deepEqual(harness.logs.screens, ['conversation:profile:notes']); assert.equal(harness.logs.splitScreens.length, 0)

      const idxBefore = harness.calls('index').length
      serverBody = '# Vault Overview\n\nUpdated silently after assistant turn.'; serverSha = 'sha-overview-2'
      await updateMeta(2)
      assert.ok(harness.calls('index').length === idxBefore + 1 && (stageHost.textContent ?? '').includes('Updated silently after assistant turn.'))

      await enterEdit(stageHost)
      serverBody = '# Vault Overview\n\nDisk changed while clean editor is open.'; serverSha = 'sha-overview-3'
      await updateMeta(3)
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Disk changed while clean editor is open.'))
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null && !buttonByText(stageHost, 'Done').disabled)

      serverBody = '# Vault Overview\n\nUpdated via manual Reload from disk in clean edit mode.'; serverSha = 'sha-overview-4'
      await openDropdownMenu(stageHost.querySelector<HTMLButtonElement>('.screen-header button[aria-label="Note actions"]')!)
      await clickMenuItemByText(stageHost, 'Reload from disk')
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Updated via manual Reload from disk in clean edit mode.'))

      await setWysiwygBody(stageHost, 'My unsaved local draft text')
      await updateMeta(4)
      assert.ok(getWysiwygBody(stageHost) === 'My unsaved local draft text' && !(stageHost.textContent ?? '').includes('Modified on disk'))
      await actClick(buttonByText(stageHost, 'Done'))
      assert.equal(harness.calls('save')[0]?.input['expectedSha256'], 'sha-overview-4')
    })
  })

  test('refreshes a renamed heading in place and keeps Markdown section and list controls working', async () => {
    const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
    const path = 'topics/overview.md'
    const original = '## Original title\n\nSection text.\n\n- - Child item\n    - Grandchild\n\n## Background\n\nKeep this folded.'
    const mem = createNotesMemoryActions({ notes: { [path]: makeNoteFixture(path, 'Overview', original) } })
    await withNotesMounted({ locale: 'en', metaRev: 1, markdownView: MarkdownView, onAction: mem.onAction }, { path }, async ({ stageHost, updateMeta }) => {
      const heading = stageHost.querySelector<HTMLElement>('h2#original-title')!
      const background = stageHost.querySelector<HTMLElement>('h2#background')!
      const backgroundText = background.nextElementSibling!
      const collapse = 'button[aria-label="Collapse"]'
      const controls = '.notes-document-controls'
      const slot = heading.querySelector(controls)!
      const copyLink = slot.querySelector('button[aria-label="Copy section link"]')!
      assert.equal(slot.querySelectorAll('button').length, 2)
      await actClick(background.querySelector(collapse))
      assert.ok(backgroundText.hasAttribute('data-note-folded'))

      const updated = original.replace('Original title', 'Updated title')
      mem.noteStore[path] = makeNoteFixture(path, 'Overview', updated, { sha256: 'sha-overview-2' })
      await updateMeta(2)

      assert.ok(stageHost.querySelector('h2#updated-title') === heading)
      assert.equal(heading.textContent, 'Updated title')
      assert.equal(heading.querySelectorAll(controls).length, 1)
      assert.ok(heading.querySelector(controls) === slot && slot.contains(copyLink))
      assert.equal(slot.querySelectorAll('button').length, 2)
      assert.ok(backgroundText.hasAttribute('data-note-folded'))
      await withMockClipboard(async (clip) => {
        await actClick(copyLink)
        assert.equal(clip.copied.length, 1)
        assert.equal(new URLSearchParams(new URL(clip.copied[0]!).hash.split('?')[1]).get('sp.anchor'), 'updated-title')
      })

      const outer = stageHost.querySelector('.notes-markdown-body > ul > li')!
      const childList = outer.querySelector(':scope > ul')!
      const inner = childList.querySelector(':scope > li')!
      const grandchildList = inner.querySelector(':scope > ul')!
      await actClick(inner.querySelector(`:scope > ${controls} > ${collapse}`))
      assert.ok(grandchildList.hasAttribute('data-note-folded') && !childList.hasAttribute('data-note-folded'))
      await actClick(outer.querySelector(`:scope > ${controls} > ${collapse}`))
      assert.ok(childList.hasAttribute('data-note-folded'))
      await actClick(outer.querySelector(`:scope > ${controls} > button[aria-label="Expand"]`))
      assert.ok(!childList.hasAttribute('data-note-folded') && grandchildList.hasAttribute('data-note-folded'))

      mem.noteStore[path] = makeNoteFixture(path, 'Overview', '## Updated title\n\nSection text.', { sha256: 'sha-overview-3' })
      await updateMeta(3)
      assert.equal(stageHost.querySelectorAll(`.notes-markdown-body ${controls}`).length, 1)
      assert.ok(stageHost.querySelector(`h2#updated-title > ${controls}`) === slot)
    })

  })

  test('Open Notes Assistant scopes a cold lookup to one human root and opens its ID', async () => {
    const nonHuman: ConversationSummary[] = [{ ...makeNotesConv(11, 'notes'), parentConversationId: 1, ownedBy: 'helmx' }, { ...makeNotesConv(12, 'notes'), ownedBy: 'helmx' }]
    const mem = createNotesMemoryActions()
    let result: { conversations: ConversationSummary[] } | Error = { conversations: [] }
    await withNotesMounted({ locale: 'en', isSplit: false, hostedSidebar: true, conversations: nonHuman, metaRev: 0,
      onAction: (id, input) => {
        if (id !== 'list') return mem.onAction(id, input)
        if (result instanceof Error) throw result
        return result
      },
    }, {}, async ({ stageHost, harness }) => {
      const assistant = buttonByText(stageHost, 'Assistant')
      assert.deepEqual(harness.calls('list'), [])
      await actClick(assistant)
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])
      assert.deepEqual(harness.logs.actions.filter(a => a.actionId === 'list'), [
        { pluginId: 'core:conversations', actionId: 'list', input: { profileId: 'notes', level: 'top', ownedBy: 'human', limit: 1 } },
      ])
      result = { conversations: [makeNotesConv(13, 'notes')] }
      await actClick(assistant)
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes', 'conversation:13'])
      result = new Error('Hub unreachable')
      await actClick(assistant)
      assert.equal(harness.logs.splitScreens.length, 2)
      assert.match(harness.logs.notices.at(-1)?.message ?? '', /Hub unreachable/)
    })
  })

  test('workspace opens mobile sidebar selections as pinned and restores a vault-qualified deep link', async () => {
    const vaults = [makeVault('default', 'Default Vault', '/mock/notes'), makeVault('work', 'Work Docs', '/mock/work')]
    const work = makeNoteFixture('spec.md', 'Work Spec', 'Work spec body.')
    const mem = createNotesMemoryActions({ onAction: (id, input) => {
      if (id === 'vaults') return { vaults }
      if (id === 'read' && input['vault'] === 'work') return work
    } })
    const media = mockMatchMedia((query) => query.includes('max-width: 860px'))
    try {
      await withNotesHost({ hostedSidebar: true, onAction: mem.onAction }, {}, async ({ host, getParams, store }) => {
        const sidebar = host.querySelector('.sidebar-plugin-slot')!
        await expandSidebarDir(sidebar, 'topics')
        await actClick(findSidebarFile(sidebar, 'Linked Guide'))
        assert.equal(getParams()['path'], 'topics/linked.md')
        const tabs = store.getWorkspaceTabs().strip
        assert.equal(tabs.tabs.find((tab) => tab.key === tabs.activeKey)?.preview ?? false, false)
      })
    } finally { media.restore() }
    await withNotesHost({ onAction: mem.onAction }, { vault: 'work', path: 'spec.md' }, ({ host, pane, getParams }) => {
      assert.equal(getParams()['vault'], 'work')
      assert.equal(pane().querySelector('h1.notes-doc-title')?.textContent, 'Work Spec')
      assert.ok(!findTabItem(host, 'Work Spec').classList.contains('is-preview'))
    })
  })

  test('SSR renderToString: renders safely without browser DOM globals', () => {
    const h = createNotesClient({ metaRev: 0, locale: 'zh-CN', onAction: () => SAMPLE_INDEX })
    const html = renderToString(e(PluginClientHostContext.Provider, { value: h.port }, e(PluginClientContext.Provider, { value: h.ctx },
      e(getNotesComponents().NotesLibraryScreen, { pluginId: 'builtin:notes', screenId: 'library', isSplit: false, params: {}, setParams: () => {}, inlineDialog: true }))))
    assert.ok(html.includes('笔记库') && html.includes('笔记助手') && html.includes('正在加载笔记库...') && !EMOJI_RE.test(html))
  })

  test('Sidebar folder CRUD (create/rename/delete with 409 folder_not_empty non-.md guard) & file rename/move dialogs', async () => {
    const refreshed = deferred<void>()
    const mem = createNotesMemoryActions({
      onAction: async (id, input, store) => {
        if (id === 'index' && mem.indexData.tree.some(n => n.path === 'archive')) await refreshed.promise
        if (id === 'create_folder') { const p = String(input['path'] ?? ''); mem.indexData.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] }); return { path: p, created: true } }
        if (id === 'rename_folder') {
          const [oldP, newP] = [String(input['path'] ?? ''), String(input['newPath'] ?? '')]
          for (const node of mem.indexData.tree) if (node.kind === 'dir' && node.path === oldP) { node.name = newP; node.path = newP; for (const ch of node.children ?? []) ch.path = `${newP}${ch.path.slice(oldP.length)}` }
          const movedNotes: Array<{ oldPath: string; path: string }> = []
          for (const n of mem.indexData.notes) if (n.path.startsWith(`${oldP}/`)) {
            const prev = n.path; n.path = `${newP}${prev.slice(oldP.length)}`; n.folder = newP; movedNotes.push({ oldPath: prev, path: n.path })
            if (store[prev]) { store[n.path] = { ...store[prev], path: n.path }; delete store[prev] }
          }
          return { oldPath: oldP, path: newP, movedNotes, updatedLinks: [] }
        }
        if (id === 'delete_folder') {
          const [p, rec] = [String(input['path'] ?? ''), input['recursive'] === true]
          if (p === 'reading' && !rec) throw Object.assign(new Error('folder not empty'), { code: 'folder_not_empty', status: 409, details: { path: 'reading', noteCount: 0, otherFileCount: 2 } })
          mem.indexData.tree = mem.indexData.tree.filter((n) => n.path !== p)
          return { path: p, deleted: true, deletedNotes: [], deletedOtherFiles: rec ? 2 : 0, deletedAssets: [], retainedAssets: [] }
        }
        return undefined
      },
    })
    mem.indexData.tree.push({ name: 'reading', path: 'reading', kind: 'dir', count: 0, children: [] })

    await withNotesMounted({ locale: 'en', hostedSidebar: true, metaRev: 1, onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ stageHost, sidebarSlot, getParams, harness }) => {
      await actClick(sidebarSlot!.querySelector('button[aria-label="New folder"]'))
      const folderInput = stageHost.querySelector<HTMLInputElement>('.helmx-modal input')!
      await actType(folderInput, 'assets'); await actClick(buttonByText(stageHost, 'Create'))
      assert.ok((stageHost.textContent ?? '').includes('reserved') && harness.calls('create_folder').length === 0)
      await actType(folderInput, 'archive'); await actClick(buttonByText(stageHost, 'Create'))
      assert.deepEqual(harness.calls('create_folder')[0]?.input, { path: 'archive' })
      await act(async () => refreshed.resolve())
      await waitForCondition(() => !!sidebarSlot!.querySelector('button[title="archive"]'))
      assert.ok(sidebarSlot!.querySelector('button[aria-label="Collapse folder archive"]'))

      await openDropdownMenu(sidebarSlot!.querySelector<HTMLButtonElement>('button[aria-label="Folder actions for topics"]')!)
      await clickMenuItemByText(stageHost, 'Rename / Move')
      const renameInput = stageHost.querySelector<HTMLInputElement>('.helmx-modal input')!
      assert.equal(renameInput.value, 'topics')
      await actType(renameInput, 'guides'); await actClick(buttonByText(stageHost, 'Save'))
      assert.deepEqual(harness.calls('rename_folder')[0]?.input, { path: 'topics', newPath: 'guides' })
      assert.equal(getParams()['path'], 'guides/overview.md')

      await openDropdownMenu(sidebarSlot!.querySelector<HTMLButtonElement>('button[aria-label="Folder actions for reading"]')!)
      await clickMenuItemByText(stageHost, 'Delete'); await settle()
      assert.ok(stageHost.querySelector('[role="alertdialog"]')?.textContent?.includes('Delete folder?'))
      assert.ok((stageHost.textContent ?? '').includes('2 non-note file(s)'))
      await actClick(buttonByText(stageHost, 'Delete'))
      assert.deepEqual(harness.calls('delete_folder').map((a) => a.input), [{ path: 'reading' }, { path: 'reading', recursive: true }])
    })
  })

  test('NoteStreamView cards render multi-line preview and expose right-side `...` dropdown (rename, move, delete)', async () => {
    const mem = createNotesMemoryActions({
      onAction: (id, input, store) => id === 'list_assets' ? { assets: [], complete: true } : id === 'delete' ? (delete store[String(input['path'] ?? '')], mem.indexData.notes = mem.indexData.notes.filter((n) => n.path !== String(input['path'] ?? '')), { path: String(input['path'] ?? ''), deleted: true, deletedAssets: [], retainedAssets: [] }) : undefined,
    })
    mem.indexData.notes = mem.indexData.notes.map((n) =>
      n.path === 'inbox/2026-04/20260412-1030-idea.md' ? { ...n, preview: 'Line one **summary** with [spec](./spec.md).\n\n- Bullet item A\n- [x] Done item B\n\n| Col | Val |\n| --- | ---: |\n| Alpha | 42 |' }
      : n.path === 'topics/linked.md' ? { ...n, preview: '| 1 | 2 | 3 |\n| :- | :- | :- |\n| 王 | | |\n| 啊 | | |\n\n> [!TIP]\n> 1' } : n,
    )

    await withNotesMounted({ onAction: mem.onAction }, {}, async ({ stageHost, getParams, harness }) => {
      const ideaCard = findCard(stageHost, 'Quick Architecture Idea')
      const ideaPreview = ideaCard.querySelector<HTMLElement>('.notes-card-preview')!
      assert.ok(ideaPreview.querySelector('strong')?.textContent === 'summary' && ideaPreview.textContent?.includes('spec') && ideaPreview.querySelectorAll('ul li').length === 2 && ideaPreview.querySelector('.notes-card-md-check')?.getAttribute('data-checked') === 'true' && ideaPreview.querySelectorAll('table thead th').length === 2 && ideaPreview.querySelectorAll('table tbody td')[1]?.textContent === '42' && ideaPreview.querySelectorAll('a, button, input, [tabindex]').length === 0)

      const linkedPreview = findCard(stageHost, 'Linked Guide').querySelector<HTMLElement>('.notes-card-preview')!
      assert.deepEqual([...linkedPreview.querySelectorAll('table thead th')].map((el) => el.textContent), ['1', '2', '3'])
      assert.equal(linkedPreview.querySelectorAll('table tbody tr').length, 2)
      assert.deepEqual([...linkedPreview.querySelectorAll('table tbody tr')[0]!.querySelectorAll('td')].map((el) => el.textContent), ['王', '\u00A0', '\u00A0'])
      assert.ok(linkedPreview.querySelector('.notes-card-md-quote--tip') !== null && (findCard(stageHost, 'Vault Overview').querySelector('.notes-card-preview')?.textContent ?? '').includes('Read the linked guide'))

      const [mainBtn, moreBtn, timeEl] = [ideaCard.querySelector<HTMLButtonElement>('.notes-card-main')!, ideaCard.querySelector<HTMLButtonElement>('.notes-card-more-btn')!, ideaCard.querySelector<HTMLElement>('.notes-card-time')!]
      assert.ok(!mainBtn.contains(moreBtn) && !mainBtn.contains(timeEl) && moreBtn.getAttribute('tabindex') === '-1')
      await actClick(ideaCard); await actClick(ideaPreview); await actClick(timeEl); await flushAct(1); assert.equal(getParams()['path'], undefined)

      mainBtn.focus(); await actKey(mainBtn, 'ArrowRight'); assert.ok(document.activeElement === moreBtn)
      await actKey(moreBtn, 'ArrowLeft'); assert.ok(document.activeElement === mainBtn)

      await openDropdownMenu(moreBtn); assert.equal(getParams()['path'], undefined)
      await clickMenuItemByText(stageHost, 'Rename')
      const renameInput = stageHost.querySelector<HTMLInputElement>('.helmx-modal input')!; assert.equal(renameInput.value, 'Quick Architecture Idea')
      await actType(renameInput, 'Refined Idea'); await actClick(buttonByText(stageHost, 'Save'))
      assert.deepEqual(harness.calls('rename')[0]?.input, { path: 'inbox/2026-04/20260412-1030-idea.md', title: 'Refined Idea' })

      await openDropdownMenu(findCard(stageHost, 'Refined Idea').querySelector<HTMLButtonElement>('.notes-card-more-btn')!)
      await clickMenuItemByText(stageHost, 'Move to...'); await actClick(findByText(stageHost, '.notes-move-folder-option', 'topics')); await actClick(buttonByText(stageHost, 'Move'))
      assert.deepEqual(harness.calls('rename')[1]!.input, { path: 'inbox/2026-04/Refined Idea.md', newPath: 'topics/Refined Idea.md' })

      await openDropdownMenu(findCard(stageHost, 'Refined Idea').querySelector<HTMLButtonElement>('.notes-card-more-btn')!)
      await clickMenuItemByText(stageHost, 'Delete'); await settle(); assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      await actClick(buttonByText(stageHost, 'Delete'))
      assert.deepEqual(harness.calls('delete')[0]?.input, { path: 'topics/Refined Idea.md' })
    })
  })

  test('moving to a new folder keeps both requests in the original vault after navigation', async () => {
    const folder = deferred<{ created: boolean; path: string; nodeId: string; vault: string }>()
    const vaults = [makeVault('work', 'Work Docs', '/mock/work'), makeVault('personal', 'Personal Notes', '/mock/personal')]
    const mem = createNotesMemoryActions({ onAction: (id) => {
      if (id === 'vaults') return { vaults }
      if (id === 'create_folder') return folder.promise
    } })
    await withNotesMounted({ onAction: mem.onAction }, { vault: 'work' }, async ({ stageHost, harness, getParams }) => {
      const card = findCard(stageHost, 'Quick Architecture Idea')
      await openDropdownMenu(card.querySelector<HTMLButtonElement>('.notes-card-more-btn')!)
      await clickMenuItemByText(stageHost, 'Move to...')
      await actClick(buttonByText(stageHost, 'New folder'))
      await actType(stageHost.querySelector<HTMLInputElement>('input[placeholder="e.g. projects/alpha"]'), 'archive')
      await actClick(buttonByText(stageHost, 'Move'))
      assert.deepEqual(harness.calls('create_folder')[0]?.input, { vault: 'work', path: 'archive' })
      await act(async () => harness.ctx.openScreen('screen:builtin:notes/library?vault=personal'))
      assert.equal(getParams()['vault'], 'personal')
      assert.ok(stageHost.querySelector('[role="dialog"]') === null)
      await act(async () => folder.resolve({ created: true, path: 'archive', nodeId: 'local', vault: 'work' }))
      await waitForCondition(() => harness.calls('rename').length > 0)
      assert.deepEqual(harness.calls('rename')[0]?.input, {
        vault: 'work', path: 'inbox/2026-04/20260412-1030-idea.md', newPath: 'archive/20260412-1030-idea.md',
      })
    })
  })

  test('clearing and retyping a search never brings back stale remote hits while the next request is pending', async () => {
    const second = deferred<{ hits: [] }>()
    let searches = 0
    const mem = createNotesMemoryActions({ onAction: id => {
      if (id !== 'search') return undefined
      return ++searches === 1 ? { hits: [{ path: 'removed.md', title: 'Removed Note', excerpt: 'former hit', modifiedAt: 1 }] } : second.promise
    } })
    await withNotesMounted({ onAction: mem.onAction }, {}, async ({ stageHost }) => {
      const input = stageHost.querySelector<HTMLInputElement>('.notes-stream-search input')!
      await actType(input, 'needle')
      await waitForCondition(() => stageHost.textContent?.includes('Removed Note') === true)
      await actType(input, '')
      await actType(input, 'needle')
      await waitForCondition(() => searches === 2)
      assert.ok(!stageHost.textContent?.includes('Removed Note'))
      await act(async () => second.resolve({ hits: [] }))
    })
  })

  test('NoteStreamView header SearchBox syncs with sidebar, supplements deep-body FTS5 hits with snippets without reordering, and powers cross-folder rescue', async () => {
    const mem = createNotesMemoryActions({
      onAction: (id, input) => id !== 'search' ? undefined : String(input['query'] ?? '').toLowerCase() === 'deepsecretphrase'
        ? { hits: [{ vault: 'default', nodeId: 'local', path: 'topics/linked.md', target: 'screen:builtin:notes/library?path=topics%2Flinked.md', title: 'Linked Guide', tags: ['guide'], excerpt: 'Arrived via relative Markdown link.', snippet: '...paragraph 30 mentions deepsecretphrase in full detail...', modifiedAt: MODIFIED_LINKED_MS, score: 95, line: 30, endLine: 31, revision: 'f'.repeat(64) }], hasMore: false }
        : { hits: [], hasMore: false },
    })
    await withNotesMounted({ locale: 'en', hostedSidebar: true, onAction: mem.onAction }, { folder: 'inbox/2026-04' }, async ({ stageHost, sidebarSlot, getParams }) => {
      const streamSearch = stageHost.querySelector<HTMLInputElement>('.notes-stream-search input[type="text"]')!
      const sidebarSearch = sidebarSlot!.querySelector<HTMLInputElement>('.notes-sidebar-search input[type="text"]')!
      await actType(streamSearch, 'deepsecretphrase'); assert.equal(sidebarSearch.value, 'deepsecretphrase')
      await waitForCondition(() => (stageHost.textContent ?? '').includes('View 1 match in All Notes'), 2000)
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 0)
      await actClick(buttonByText(stageHost, 'View 1 match in All Notes'))
      assert.ok(getParams()['folder'] === undefined && stageHost.querySelectorAll('.notes-card').length === 1)
      const matched = stageHost.querySelector<HTMLElement>('.notes-card')!
      assert.ok((matched.querySelector('.notes-card-title')?.textContent ?? '').includes('Linked Guide') && matched.querySelector('.notes-card-excerpt')?.textContent === '...paragraph 30 mentions deepsecretphrase in full detail...')
      await actClick(findCardMain(stageHost, 'Linked Guide'))
      assert.deepEqual([getParams()['path'], getParams()['anchor'], getParams()['revision']], ['topics/linked.md', 'L30-L31', 'f'.repeat(64)])
    })
  })
})
