/**
 * `builtin:notes` client DOM tests — stream, sidebar portal, multi-note tabs, reader/editor, attachments, search, refresh, and SSR.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { PluginClientContext, PluginClientHostContext } from '@helmx/plugin-client'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  CAPTURED_IDEA_ISO,
  EMOJI_RE,
  MODIFIED_IDEA_MS,
  MODIFIED_LINKED_MS,
  MODIFIED_OVERVIEW_MS,
  SAMPLE_INDEX,
  SAMPLE_NOTES,
  actClick,
  actKey,
  actType,
  buttonByText,
  clickAndSettle,
  clickMenuItemByText,
  createDomWysiwygLoader,
  createHarness,
  createNotesMemoryActions,
  e,
  enterEdit,
  expandSidebarDir,
  findSidebarFile,
  findTabItem,
  findTabTrigger,
  flushAct,
  flushMacrotask,
  formatExpectedLocalMinute,
  formatExpectedShortDate,
  getNotesComponents,
  getWysiwygBody,
  loadNotesComponents,
  makeNoteFixture,
  makeNotesConv,
  noteLineMeta,
  openDropdownMenu,
  setWysiwygBody,
  settle,
  waitForCondition,
  waitForProseMirror,
  withNotesMounted,
} from './helpers/notes-client-harness.js'

const findCard = (scope: ParentNode, text: string): HTMLElement => {
  const found = [...scope.querySelectorAll('.notes-card')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected card "${text}"`)
  return found as HTMLElement
}

const findCardMain = (scope: ParentNode, text: string): HTMLButtonElement =>
  findCard(scope, text).querySelector('.notes-card-main') as HTMLButtonElement

describe('notes-client-interactions', () => {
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

  test('Unified stream: zero Emoji/native controls/nested buttons/ScreenToolbar/MasterDetail, on-demand TabStrip, compact dates, and relative folder hide', async () => {
    const mem = createNotesMemoryActions()
    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, conversations: [], metaRev: 1, onAction: mem.onAction },
      {},
      async ({ host, stageHost, sidebarSlot, getParams, harness }) => {
        assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)
        assert.equal(host.querySelectorAll('select').length, 0)
        assert.equal(host.querySelectorAll('input[type="search"]').length, 0)
        assert.equal(host.querySelectorAll('button button').length, 0)
        assert.equal(host.querySelectorAll('.screen-toolbar').length, 0)
        assert.equal(host.querySelectorAll('.helmx-master-detail').length, 0)
        assert.ok(sidebarSlot !== null && sidebarSlot.querySelector('.notes-sidebar-inner') !== null)
        assert.ok(stageHost.querySelector('.notes-folders-popover-trigger') === null)
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        assert.ok(stageHost.querySelector('.notes-tag-bar') === null)
        assert.ok(host.querySelector('button[aria-label="Refresh"]') !== null)

        const assistantBtn = buttonByText(host, 'Assistant')
        assert.equal(assistantBtn.getAttribute('aria-label'), 'Open Notes Assistant')
        await actClick(assistantBtn)
        assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])

        const titles = [...stageHost.querySelectorAll('.notes-card-title')].map((el) => el.textContent)
        assert.deepEqual(titles, ['Vault Overview', 'Quick Architecture Idea', 'Linked Guide', 'Reading Clipping'])

        const ideaCard = findCard(stageHost, 'Quick Architecture Idea')
        const ideaCardTimeEl = ideaCard.querySelector('.notes-card-time') as HTMLElement
        assert.equal(ideaCardTimeEl.textContent ?? '', formatExpectedShortDate(MODIFIED_IDEA_MS))
        assert.equal(ideaCardTimeEl.getAttribute('title'), formatExpectedLocalMinute(MODIFIED_IDEA_MS))
        assert.notEqual(ideaCardTimeEl.textContent ?? '', formatExpectedShortDate(Date.parse(CAPTURED_IDEA_ISO)))

        const folderBadge = ideaCard.querySelector('.notes-card-folder') as HTMLButtonElement
        assert.equal(folderBadge.textContent?.trim(), 'inbox/2026-04')
        await actClick(folderBadge)
        await flushAct(1)
        assert.equal(getParams()['folder'], 'inbox/2026-04')
        assert.equal(harness.logs.paramUpdates.at(-1)?.push, undefined)
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        assert.equal(stageHost.querySelectorAll('.notes-card-folder').length, 0)
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 2)

        await actClick(stageHost.querySelector('.notes-stream-breadcrumb .notes-breadcrumb-btn'))
        await flushAct(1)
        assert.equal(getParams()['folder'], undefined)
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 4)
      },
    )
  })

  test('Screen sidebar Portal takeover: collapsed-by-default tree, iconless file rows, data-sidebar-nav-close mobile gating, roving arrow nav, and split-pane Folders Popover fallback', async () => {
    const mem = createNotesMemoryActions()
    let primaryLogs!: ReturnType<typeof createHarness>['logs']
    await withNotesMounted(
      { locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: mem.onAction },
      {},
      async ({ sidebarSlot, getParams, harness }) => {
        primaryLogs = harness.logs
        assert.ok(sidebarSlot !== null)
        assert.ok(harness.logs.sidebarClaims.some((c) => c.claimed === true && c.label === '笔记库'))
        assert.equal(sidebarSlot.querySelectorAll('button button').length, 0)

        const searchInput = sidebarSlot.querySelector('input[type="text"]') as HTMLInputElement
        assert.equal(searchInput.placeholder, '筛选当前笔记库...')
        assert.equal(sidebarSlot.querySelector('.notes-all-notes-btn')?.getAttribute('data-sidebar-nav-close'), 'true')

        const topicsRow = [...sidebarSlot.querySelectorAll('.notes-tree-dir-row')].find(
          (row) => (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics',
        )!
        const topicsChevron = topicsRow.querySelector('.notes-tree-chevron') as HTMLButtonElement
        const topicsLabelBtn = topicsRow.querySelector('.notes-tree-dir-btn') as HTMLButtonElement
        assert.equal(topicsChevron.getAttribute('data-sidebar-nav-close'), null)
        assert.equal(topicsLabelBtn.getAttribute('data-sidebar-nav-close'), 'true')
        assert.equal(topicsChevron.getAttribute('aria-expanded'), 'false')
        assert.equal(sidebarSlot.querySelectorAll('.notes-tree-file').length, 0)

        const closesBeforeChevron = harness.logs.mobileCloses
        await actClick(topicsChevron)
        assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true')
        assert.equal(harness.logs.mobileCloses, closesBeforeChevron)
        assert.equal(getParams()['folder'], undefined)

        await actClick(topicsChevron)
        assert.equal(topicsChevron.getAttribute('aria-expanded'), 'false')
        assert.equal(harness.logs.mobileCloses, closesBeforeChevron)

        await actClick(topicsLabelBtn)
        await flushAct(1)
        assert.equal(getParams()['folder'], 'topics')
        assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true')
        assert.equal(harness.logs.mobileCloses, closesBeforeChevron + 1)

        const fileBtn = sidebarSlot.querySelector('.notes-tree-file') as HTMLButtonElement
        assert.equal(fileBtn.getAttribute('data-sidebar-nav-close'), 'true')
        assert.ok(fileBtn.querySelector('svg') === null)

        const navItems = [...sidebarSlot.querySelectorAll('.notes-nav-item')] as HTMLElement[]
        assert.ok(navItems.length >= 3)
        navItems[0]!.focus()
        await actKey(navItems[0]!, 'ArrowDown')
        assert.ok(document.activeElement === navItems[1])
        await actKey(navItems[1]!, 'ArrowUp')
        assert.ok(document.activeElement === navItems[0])
      },
    )
    assert.equal(primaryLogs.sidebarClaims.at(-1)?.claimed, false)

    await withNotesMounted(
      { locale: 'zh-CN', isSplit: true, hostedSidebar: false, onAction: mem.onAction },
      {},
      async ({ stageHost, getParams }) => {
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        const foldersBtn = stageHost.querySelector('.notes-stream-header .notes-folders-popover-trigger')
        assert.ok(foldersBtn !== null)
        assert.ok(stageHost.querySelector('.notes-sidebar-inner') === null)

        await actClick(foldersBtn)
        await flushAct(1)
        const popSidebar = stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner')!
        assert.ok(popSidebar !== null)

        await actClick(popSidebar.querySelector('.notes-tree-chevron'))
        assert.ok(stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner') !== null)

        const topicsBtn = [...popSidebar.querySelectorAll('.notes-tree-dir-btn')].find((el) =>
          (el.textContent ?? '').includes('topics'),
        )
        await actClick(topicsBtn)
        await flushAct(1)
        assert.equal(getParams()['folder'], 'topics')
        assert.ok(stageHost.querySelector('.notes-folders-popover') === null)

        await clickAndSettle(stageHost.querySelector('.notes-card-main'))
        assert.ok(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-leading .notes-folders-popover-trigger') !== null)
      },
    )
  })

  test('Multi-Note TabStrip + Activity keep-alive: on-demand TabStrip, preview vs pinned, switching preserves dirty draft & Undo/Redo, dirty close ConfirmDialog, localStorage primary-only & pruning', async () => {
    const editorCounters = { mounts: 0, destroys: 0 }
    let failSaveOnClose = false
    const mem = createNotesMemoryActions({
      onSave: (input) => {
        if (failSaveOnClose) throw new Error('save blocked on close')
        const content = String(input['content'] ?? '')
        return {
          path: String(input['path'] ?? ''),
          content,
          sha256: 'sha-saved-tab',
          modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
          size: content.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader(editorCounters),
        onAction: mem.onAction,
      },
      {},
      async ({ stageHost, sidebarSlot, getParams }) => {
        assert.ok(sidebarSlot !== null)
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)

        await expandSidebarDir(sidebarSlot, 'topics')
        await clickAndSettle(findSidebarFile(sidebarSlot, 'Vault Overview'))

        let tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
        assert.equal(tabItems.length, 1)
        assert.ok(stageHost.querySelector('.notes-list-tab-btn') !== null)
        assert.equal(tabItems[0]!.classList.contains('is-preview'), false)
        assert.equal(getParams()['path'], 'topics/overview.md')

        await clickAndSettle(findSidebarFile(sidebarSlot, 'Linked Guide'))
        tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
        assert.equal(tabItems.length, 2)
        assert.ok((tabItems[1]!.textContent ?? '').includes('Linked Guide'))
        assert.equal(tabItems[1]!.classList.contains('is-preview'), false)

        await clickAndSettle(findSidebarFile(sidebarSlot, 'Vault Overview'))
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)

        await enterEdit(stageHost)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-preview'), false)

        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-dirty'), true)
        assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Unsaved'))
        assert.equal(buttonByText(stageHost, 'Done').disabled, false)

        const unloadEv = new Event('beforeunload', { cancelable: true })
        window.dispatchEvent(unloadEv)
        assert.equal(unloadEv.defaultPrevented, true)

        failSaveOnClose = true
        await actClick(findTabTrigger(stageHost, 'Linked Guide'))
        await flushAct(1)
        assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false)
        assert.equal(getParams()['path'], 'topics/linked.md')
        assert.equal(editorCounters.destroys, 0)

        await actClick(findTabTrigger(stageHost, 'Vault Overview'))
        await flushAct(1)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-dirty'), true)

        await actClick(stageHost.querySelector('button[aria-label="Undo"]'))
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-dirty'), false)
        assert.ok(stageHost.querySelector('.notes-autosave-status') === null)

        await actClick(stageHost.querySelector('button[aria-label="Redo"]'))
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-dirty'), true)

        await actClick(findTabItem(stageHost, 'Linked Guide').querySelector('.helmx-tab-strip-close'))
        await flushAct(1)
        assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false)
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)

        const overviewCloseBtn = findTabItem(stageHost, 'Vault Overview').querySelector('.helmx-tab-strip-close')
        await actClick(overviewCloseBtn)
        await flushAct(1)
        assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))

        await actClick(buttonByText(stageHost, 'Keep editing'))
        await flushAct(1)
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)
        assert.equal(editorCounters.destroys, 0)

        await actClick(overviewCloseBtn)
        await flushAct(1)
        await actClick(buttonByText(stageHost, 'Discard changes'))
        await flushAct(1)
        assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
        assert.equal(getParams()['path'], undefined)
        assert.equal(editorCounters.destroys, 1)
      },
    )

    const prunedIndex = {
      ...structuredClone(SAMPLE_INDEX),
      notes: SAMPLE_INDEX.notes.filter((n) => n.path !== 'topics/overview.md'),
    }
    let dirtyPruneFlag = false
    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        onAction: (actionId, input) => {
          if (actionId === 'index') return dirtyPruneFlag ? structuredClone(prunedIndex) : structuredClone(SAMPLE_INDEX)
          if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
          return {}
        },
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, rerender }) => {
        await enterEdit(stageHost)
        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        dirtyPruneFlag = true
        setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [] })
        await rerender()
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)
      },
    )
  })

  test('Incremental rendering: renders 30 cards initially, auto-loads via IntersectionObserver, and loads remaining batches on Show more', async () => {
    const manyNotes = Array.from({ length: 95 }, (_, idx) => ({
      path: `inbox/2026-04/note-${String(idx + 1).padStart(3, '0')}.md`,
      title: `Bulk Note ${idx + 1}`,
      excerpt: `Excerpt for bulk note ${idx + 1}`,
      tags: ['bulk'],
      modifiedAt: 1776000000000 - idx * 60_000,
      size: 64,
      folder: 'inbox/2026-04',
    }))
    const bigIndex = {
      vaultDir: '/tmp-vault/notes',
      notes: manyNotes,
      tree: [
        {
          name: 'inbox',
          path: 'inbox',
          kind: 'dir',
          count: 95,
          children: [
            {
              name: '2026-04',
              path: 'inbox/2026-04',
              kind: 'dir',
              count: 95,
              children: manyNotes.map((n) => ({
                name: n.path.split('/').at(-1)!,
                path: n.path,
                kind: 'file',
                title: n.title,
                modifiedAt: n.modifiedAt,
              })),
            },
          ],
        },
      ],
      tags: [{ tag: 'bulk', count: 95 }],
    }

    const observerCallbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = []
    const prevObserver = globalThis.IntersectionObserver
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observerCallbacks.push(cb)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockIntersectionObserver

    try {
      await withNotesMounted(
        { locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: (id) => (id === 'index' ? bigIndex : {}) },
        {},
        async ({ stageHost }) => {
          assert.equal(stageHost.querySelectorAll('.notes-card').length, 30)
          assert.ok(observerCallbacks.length >= 1)

          await act(async () => observerCallbacks.at(-1)!([{ isIntersecting: true }]))
          assert.equal(stageHost.querySelectorAll('.notes-card').length, 60)

          await actClick(buttonByText(stageHost, '显示更多 (剩余 35 条)'))
          assert.equal(stageHost.querySelectorAll('.notes-card').length, 90)
          await actClick(buttonByText(stageHost, '显示更多 (剩余 5 条)'))
          assert.equal(stageHost.querySelectorAll('.notes-card').length, 95)
          assert.ok(stageHost.querySelector('.notes-stream-more') === null)
        },
      )
    } finally {
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevObserver
    }
  })

  test('Reader & Editor: minimal paper header, pure Markdown body rendering, ... note menu (copy path/reload/delete), CAS save & 409 conflict', async () => {
    let failConflictOnce = true
    const mem = createNotesMemoryActions({
      onAction: (actionId, input, store) => {
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          const found = store[p]
          if (!found) throw new Error(`not found: ${p}`)
          return structuredClone(found)
        }
        if (actionId === 'delete') {
          const p = String(input['path'] ?? '')
          delete store[p]
          mem.indexData.notes = mem.indexData.notes.filter((n) => n.path !== p)
          return { path: p, deleted: true }
        }
        return undefined
      },
      onSave: (input, store) => {
        if (failConflictOnce) {
          failConflictOnce = false
          throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
        }
        const p = String(input['path'] ?? '')
        const content = String(input['content'] ?? '')
        store[p] = { ...store[p]!, content, ...noteLineMeta(content), sha256: 'sha-idea-2' }
        return { path: p, content, sha256: 'sha-idea-2', modifiedAt: 1775999000000, size: content.length }
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      {},
      async ({ stageHost, getParams, harness }) => {
        await clickAndSettle(findCardMain(stageHost, 'Vault Overview'))
        assert.equal(getParams()['path'], 'topics/overview.md')
        assert.equal(harness.logs.paramUpdates.at(-1)?.push, true)

        for (const sel of [
          '.notes-reader-head',
          '.helmx-mono-id',
          '.notes-doc-header-controls',
          '.notes-doc-menu-trigger',
        ]) {
          assert.ok(stageHost.querySelector(sel) === null)
        }
        const tabStripTrailing = stageHost.querySelector('.helmx-tab-strip-trailing')!
        assert.ok((tabStripTrailing.textContent ?? '').includes('Edit'))
        assert.ok(tabStripTrailing.querySelector('.pane-action-label')?.textContent?.includes('Edit'))
        assert.ok(tabStripTrailing.querySelector('button[aria-label="Copy full note"]') === null)
        assert.equal((tabStripTrailing.textContent ?? '').includes('Ask AI'), false)
        assert.equal((tabStripTrailing.textContent ?? '').includes('Delete'), false)
        assert.ok(stageHost.querySelector('h1.notes-doc-title')?.textContent?.includes('Vault Overview'))

        const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement
        assert.equal((mdBody.textContent ?? '').includes('# Vault Overview'), true)
        assert.ok((mdBody.textContent ?? '').includes('See Linked Guide'))

        const copiedValues: string[] = []
        const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => void copiedValues.push(text) },
        })
        try {
          const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
          await openDropdownMenu(tabMenuTrigger)
          const menuItems = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
          assert.ok((menuItems[0] ?? '').includes('Ask AI'))
          const menuText = menuItems.join(' | ')
          for (const item of [
            'Version History',
            'Copy full note',
            'Copy path',
            'Reload from disk',
            'Delete',
            'Close',
          ]) {
            assert.ok(menuText.includes(item))
          }
          assert.equal(menuText.includes('Copy raw source'), false)

          await clickMenuItemByText(document.body, 'Copy full note')
          await settle()
          assert.equal(copiedValues.length, 1)
          assert.ok(copiedValues[0]!.includes('# Vault Overview'))
          assert.ok(harness.logs.notices.some((n) => n.tone === 'info' && n.message.includes('Copied note content')))

          await openDropdownMenu(tabMenuTrigger)
          await clickMenuItemByText(document.body, 'Copy path')
          await settle()
          assert.equal(copiedValues[1], 'topics/overview.md')
          assert.ok(harness.logs.notices.some((n) => n.tone === 'info' && n.message.includes('Copied path')))

          await openDropdownMenu(tabMenuTrigger)
          await clickMenuItemByText(document.body, 'Reload from disk')
          await settle()
        } finally {
          if (origClipboardDesc !== undefined) Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
          else delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }

        await act(async () => mdBody.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
        await flushAct(2)
        assert.ok(stageHost.querySelector('.notes-editor-wrap') === null, 'double-clicking prose must NOT enter edit mode')

        const relLink = [...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
        await clickAndSettle(relLink)
        assert.equal(getParams()['path'], 'topics/linked.md')
        assert.equal(harness.logs.paramUpdates.at(-1)?.push, true)

        await actClick(stageHost.querySelector('.notes-list-tab-btn'))
        await flushAct(1)
        assert.equal(getParams()['path'], undefined)
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)

        await clickAndSettle(findCardMain(stageHost, 'Quick Architecture Idea'))
        const visibleIdeaSurface = [...stageHost.querySelectorAll('.notes-reader-surface')].find(
          (el) => (el as HTMLElement).style.display !== 'none',
        ) as HTMLElement
        assert.ok(
          (visibleIdeaSurface.querySelector('.notes-reader-meta')?.textContent ?? '').includes(
            formatExpectedShortDate(MODIFIED_IDEA_MS),
          ),
        )
        assert.ok(
          (visibleIdeaSurface.querySelector('.notes-reader-time')?.getAttribute('title') ?? '').includes(
            formatExpectedLocalMinute(MODIFIED_IDEA_MS),
          ),
        )
        assert.ok((stageHost.textContent ?? '').includes('Original spoken ramble verbatim.'))

        const pm = await enterEdit(stageHost)
        assert.ok(stageHost.querySelector('.helmx-md-toolbar-mode') === null)
        assert.ok(stageHost.querySelector('.notes-autosave-status') === null)
        assert.equal(buttonByText(stageHost, 'Done').disabled, false)

        await setWysiwygBody(stageHost, '# Updated Architecture Idea\n\nEdited body.')
        await actKey(pm, 's', { ctrlKey: true })
        await settle()
        assert.ok((stageHost.textContent ?? '').includes('Modified on disk'))
        assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Conflict'))

        await clickAndSettle(buttonByText(stageHost, 'Done'))
        const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
        assert.equal(saveCalls.length, 2)
        assert.equal(saveCalls[1]!.input['expectedSha256'], 'sha-idea-1')

        await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
        await clickMenuItemByText(document.body, 'Delete')
        assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
        const confirmButtons = [...stageHost.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete')
        await clickAndSettle(confirmButtons.at(-1))
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'delete').length, 1)
        assert.equal(getParams()['path'], 'topics/linked.md')
      },
    )
  })

  test('Client Attachments: reading resolveImage + strict assets/ boundary + non-.md download interception + Attachments strip + WYSIWYG toolbar/paste/drop upload + error handling + unmount revoke', async () => {
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlCounter = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      const url = `blob:notes-test-${++urlCounter}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => void revokedUrls.push(url)

    const clickedDownloads: Array<{ href: string; download: string }> = []
    const origAnchorClick = window.HTMLAnchorElement.prototype.click
    window.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this.hasAttribute('download')) {
        clickedDownloads.push({ href: this.href, download: this.download })
        return
      }
      origAnchorClick.call(this)
    }

    const attachmentNotePath = 'inbox/2026-04/20260412-1030-idea.md'
    const attachmentNoteContent = [
      '---',
      'title: "Attachment Showcase"',
      'tags: ["arch"]',
      '---',
      '',
      'Diagram: ![Architecture](../../assets/2026-12/arch.png)',
      'Outside: ![Secret](../other/secret.png)',
      'Doc: [Design Spec](../../assets/2026-12/spec.pdf)',
    ].join('\n')
    const mem = createNotesMemoryActions()
    mem.noteStore[attachmentNotePath] = {
      ...mem.noteStore[attachmentNotePath]!,
      content: attachmentNoteContent,
      ...noteLineMeta(attachmentNoteContent),
      title: 'Attachment Showcase',
    }

    let failNextUpload = false
    let uploadSeq = 0
    try {
      await withNotesMounted(
        {
          locale: 'en',
          hostedSidebar: true,
          autoSaveDelayMs: 60_000,
          metaRev: 1,
          onAction: mem.onAction,
          onFetchRoute: async (routePath, init) => {
            const method = (init?.method ?? 'GET').toUpperCase()
            if (method === 'GET' && routePath.startsWith('/assets?')) {
              const url = new URL(routePath, 'http://localhost')
              const assetPath = url.searchParams.get('path') ?? ''
              const download = url.searchParams.get('download') === '1'
              if (assetPath === 'assets/2026-12/arch.png') {
                return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                  status: 200,
                  headers: {
                    'content-type': download ? 'application/octet-stream' : 'image/png',
                    'content-disposition': download ? 'attachment; filename="arch.png"' : 'inline; filename="arch.png"',
                  },
                })
              }
              if (assetPath === 'assets/2026-12/spec.pdf') {
                return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
                  status: 200,
                  headers: {
                    'content-type': 'application/octet-stream',
                    'content-disposition': 'attachment; filename="spec.pdf"',
                  },
                })
              }
              return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 })
            }
            if (method === 'POST' && routePath.startsWith('/assets?')) {
              if (failNextUpload) {
                failNextUpload = false
                return new Response(
                  JSON.stringify({ error: { code: 'notes_asset_too_large', message: 'Asset exceeds 20 MiB limit' } }),
                  { status: 413, headers: { 'content-type': 'application/json' } },
                )
              }
              uploadSeq += 1
              const name = new URL(routePath, 'http://localhost').searchParams.get('name') ?? `upload-${uploadSeq}.bin`
              const isPng = name.endsWith('.png')
              const storedPath = `assets/2026-12/20261203-12000${uploadSeq}-${name}`
              const relativePath = `../../${storedPath}`
              return new Response(
                JSON.stringify({
                  path: storedPath,
                  name: `20261203-12000${uploadSeq}-${name}`,
                  mime: isPng ? 'image/png' : 'application/pdf',
                  inlineSafe: isPng,
                  size: 16,
                  sha256: `sha-upload-${uploadSeq}`,
                  modifiedAt: Date.now(),
                  relativePath,
                  markdownLink: isPng ? `![${name}](${relativePath})` : `[${name}](${relativePath})`,
                }),
                { status: 201, headers: { 'content-type': 'application/json' } },
              )
            }
            return new Response('{}', { status: 404 })
          },
        },
        { path: attachmentNotePath },
        async ({ stageHost, harness }) => {
          await settle()
          const resolvedImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement | null
          assert.ok(resolvedImg !== null)
          assert.equal(resolvedImg.getAttribute('src'), 'blob:notes-test-1')
          assert.equal(resolvedImg.getAttribute('alt'), 'Architecture')
          assert.ok(stageHost.querySelector('[data-unresolved-src="../other/secret.png"]') !== null)
          assert.equal(harness.logs.fetches.some((f) => f.path.includes('secret.png')), false)

          const pdfLink = [...stageHost.querySelectorAll('a')].find(
            (a) => a.getAttribute('href') === '../../assets/2026-12/spec.pdf',
          )
          await clickAndSettle(pdfLink)
          assert.ok(
            harness.logs.fetches.some(
              (f) => f.method === 'GET' && f.path === '/assets?path=assets%2F2026-12%2Fspec.pdf&download=1',
            ),
          )
          assert.equal(clickedDownloads.length, 1)
          assert.equal(clickedDownloads[0]!.download, 'spec.pdf')

          const strip = stageHost.querySelector('.notes-attachments-strip')!
          assert.ok((strip.textContent ?? '').includes('arch.png') && (strip.textContent ?? '').includes('spec.pdf'))
          await clickAndSettle(strip.querySelector('button'))
          assert.equal(clickedDownloads.length, 2)

          const archFetchesBeforeEdit = harness.logs.fetches.filter(
            (f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png',
          ).length
          await enterEdit(stageHost)
          await settle()
          assert.equal(revokedUrls.includes('blob:notes-test-1'), false)
          assert.equal(
            harness.logs.fetches.filter((f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png').length,
            archFetchesBeforeEdit,
          )
          assert.equal(
            stageHost.querySelector('.helmx-md-host img.helmx-md-image')?.getAttribute('src'),
            'blob:notes-test-1',
          )

          const fileInput = stageHost.querySelector('input.helmx-md-file-input') as HTMLInputElement
          assert.ok(fileInput !== null && stageHost.querySelector('button[aria-label="Upload attachment"]') !== null)
          const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'diagram.png', { type: 'image/png' })
          Object.defineProperty(fileInput, 'files', { value: [pngFile], configurable: true })
          await act(async () => fileInput.dispatchEvent(new Event('change', { bubbles: true })))
          await settle()
          assert.ok(
            harness.logs.fetches.some(
              (f) => f.method === 'POST' && f.path.includes('name=diagram.png') && f.path.includes('notePath='),
            ),
          )

          const wysiwygRoot = stageHost.querySelector('.notes-wysiwyg-root') as HTMLElement
          const dispatchTransfer = async (type: 'paste' | 'drop', prop: 'clipboardData' | 'dataTransfer', file: File) => {
            const ev = new Event(type, { bubbles: true, cancelable: true })
            Object.defineProperty(ev, prop, { value: { files: [file], items: [], types: ['Files'] } })
            await act(async () => wysiwygRoot.dispatchEvent(ev))
            await settle()
          }
          await dispatchTransfer(
            'paste',
            'clipboardData',
            new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'pasted.png', { type: 'image/png' }),
          )
          assert.ok(harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=pasted.png')))

          await dispatchTransfer(
            'drop',
            'dataTransfer',
            new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'manual.pdf', { type: 'application/pdf' }),
          )
          assert.ok(harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=manual.pdf')))

          const liveMd = getWysiwygBody(stageHost)
          assert.ok(liveMd.includes('![diagram.png](../../assets/2026-12/20261203-120001-diagram.png)'))
          assert.ok(liveMd.includes('![pasted.png](../../assets/2026-12/20261203-120002-pasted.png)'))
          assert.ok(liveMd.includes('[manual.pdf](../../assets/2026-12/20261203-120003-manual.pdf)'))
          assert.equal(liveMd.includes('blob:'), false)

          failNextUpload = true
          await dispatchTransfer(
            'drop',
            'dataTransfer',
            new File([new Uint8Array([1, 2, 3])], 'too-big.png', { type: 'image/png' }),
          )
          assert.equal(getWysiwygBody(stageHost), liveMd)
          assert.ok(harness.logs.notices.some((n) => n.tone === 'error' && n.message.includes('20 MiB')))
        },
      )
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
      window.HTMLAnchorElement.prototype.click = origAnchorClick
    }
    assert.ok(revokedUrls.includes('blob:notes-test-1'))
  })

  test('Auto-search return & cross-folder search rescue', async () => {
    const mem = createNotesMemoryActions()
    await withNotesMounted(
      { locale: 'zh-CN', hostedSidebar: true, metaRev: 1, onAction: mem.onAction },
      { folder: 'topics', path: 'topics/overview.md' },
      async ({ stageHost, sidebarSlot, getParams }) => {
        const searchInput = sidebarSlot!.querySelector('input[type="text"]') as HTMLInputElement
        await actClick(buttonByText(stageHost, '编辑'))
        await actType(searchInput, 'Architecture')
        assert.equal(getParams()['path'], 'topics/overview.md')

        await clickAndSettle(buttonByText(stageHost, '完成'))
        await actType(searchInput, '')
        await actType(searchInput, 'Architecture')
        await flushAct(1)
        assert.equal(getParams()['path'], undefined)
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 0)

        await actClick(buttonByText(stageHost, '在全部笔记中查看 1 条匹配'))
        await flushAct(1)
        assert.equal(getParams()['folder'], undefined)
        assert.equal(searchInput.value, 'Architecture')
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)
        assert.ok((stageHost.querySelector('.notes-card-title')?.textContent ?? '').includes('Quick Architecture Idea'))
      },
    )
  })

  test('Live meta.rev auto-refresh & split CTA routing: refreshes clean reading/editing notes while preserving dirty draft & flagging external conflict', async () => {
    const notesConv = makeNotesConv(7, 'notes')
    let serverOverviewBody = '# Vault Overview\n\nInitial server body.'
    let serverOverviewSha = 'sha-overview-1'
    const mem = createNotesMemoryActions({
      onAction: (actionId, input) => {
        if (actionId === 'read' && String(input['path'] ?? '') === 'topics/overview.md') {
          return {
            ...SAMPLE_NOTES['topics/overview.md']!,
            content: serverOverviewBody,
            sha256: serverOverviewSha,
            ...noteLineMeta(serverOverviewBody),
          }
        }
        return undefined
      },
      onSave: (input) => {
        serverOverviewBody = String(input['content'] ?? '')
        serverOverviewSha = 'sha-overview-saved'
        return {
          path: String(input['path'] ?? ''),
          content: serverOverviewBody,
          sha256: serverOverviewSha,
          modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
          size: serverOverviewBody.length,
        }
      },
    })

    await withNotesMounted(
      {
        locale: 'en',
        isSplit: true,
        hostedSidebar: false,
        autoSaveDelayMs: 60_000,
        conversations: [notesConv],
        metaRev: 1,
        onAction: mem.onAction,
      },
      { path: 'topics/overview.md' },
      async ({ stageHost, rerender, harness }) => {
        await actClick(buttonByText(stageHost, 'Assistant'))
        assert.deepEqual(harness.logs.screens, ['conversation:profile:notes'])
        assert.equal(harness.logs.splitScreens.length, 0)

        const indexCountBefore = harness.logs.actions.filter((a) => a.actionId === 'index').length
        serverOverviewBody = '# Vault Overview\n\nUpdated silently after assistant turn.'
        serverOverviewSha = 'sha-overview-2'
        setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [notesConv] })
        await rerender()
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'index').length, indexCountBefore + 1)
        assert.ok((stageHost.textContent ?? '').includes('Updated silently after assistant turn.'))

        await enterEdit(stageHost)
        serverOverviewBody = '# Vault Overview\n\nDisk changed while clean editor is open.'
        serverOverviewSha = 'sha-overview-3'
        setBuiltinClientStub({ docs: { meta: { rev: 3 } }, conversations: [notesConv] })
        await rerender()
        await waitForCondition(() => getWysiwygBody(stageHost).includes('Disk changed while clean editor is open.'))
        assert.ok(stageHost.querySelector('.notes-autosave-status') === null)
        assert.equal(buttonByText(stageHost, 'Done').disabled, false)

        serverOverviewBody = '# Vault Overview\n\nUpdated via manual Refresh in clean edit mode.'
        serverOverviewSha = 'sha-overview-4'
        await actClick(stageHost.querySelector('button[aria-label="Refresh"]'))
        await waitForCondition(() => getWysiwygBody(stageHost).includes('Updated via manual Refresh in clean edit mode.'))

        await setWysiwygBody(stageHost, 'My unsaved local draft text')
        setBuiltinClientStub({ docs: { meta: { rev: 4 } }, conversations: [notesConv] })
        await rerender()
        assert.equal(getWysiwygBody(stageHost), 'My unsaved local draft text')
        assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

        await clickAndSettle(buttonByText(stageHost, 'Done'))
        assert.equal(harness.logs.actions.find((a) => a.actionId === 'save')?.input['expectedSha256'], 'sha-overview-4')
      },
    )
  })

  test('Open Notes Assistant CTA: ignores derived @notes subagent and helmx-owned sessions', async () => {
    const nonHumanNotesConvs: ConversationSummary[] = [
      { ...makeNotesConv(11, 'notes'), parentConversationId: 1, ownedBy: 'helmx' },
      { ...makeNotesConv(12, 'notes'), ownedBy: 'helmx' },
    ]
    await withNotesMounted(
      {
        locale: 'en',
        isSplit: false,
        hostedSidebar: true,
        conversations: nonHumanNotesConvs,
        metaRev: 0,
        onAction: (id) => (id === 'index' ? structuredClone(SAMPLE_INDEX) : {}),
      },
      {},
      async ({ stageHost, harness }) => {
        await actClick(buttonByText(stageHost, 'Assistant'))
        assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])
      },
    )
  })

  test('Card clicks & mobile sidebar taps open pinned tabs; standalone remount builds pure in-memory tabs from initialPath', async () => {
    setBuiltinClientStub({
      docs: {
        meta: { rev: 1 },
        sources: { vaults: [{ id: 'work', label: 'Work Docs', nodeId: 'local', path: '/mock/work' }] },
      },
      conversations: [],
    })
    const workIndex = {
      vaultDir: '/mock/work',
      notes: [
        {
          path: 'spec.md',
          title: 'Work Spec',
          folder: '',
          tags: ['work'],
          excerpt: 'Work vault spec note',
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: 80,
        },
      ],
      tree: [{ kind: 'file' as const, name: 'spec.md', path: 'spec.md', title: 'Work Spec' }],
      tags: [{ tag: 'work', count: 1 }],
    }
    const workNote = makeNoteFixture('spec.md', 'Work Spec', '---\ntitle: "Work Spec"\n---\n\nWork spec body.', {
      size: 80,
      sha256: 'sha-work-spec',
    })
    const handleAction = (actionId: string, input: Record<string, unknown>) => {
      const vault = input['vault']
      if (actionId === 'vaults') {
        return {
          vaults: [
            {
              id: 'default',
              label: 'Default Vault',
              nodeId: 'local',
              path: '/mock/notes',
              isDefault: true,
              exists: true,
              online: true,
            },
            {
              id: 'work',
              label: 'Work Docs',
              nodeId: 'local',
              path: '/mock/work',
              isDefault: false,
              exists: true,
              online: true,
            },
          ],
        }
      }
      if (actionId === 'index') return vault === 'work' ? structuredClone(workIndex) : structuredClone(SAMPLE_INDEX)
      if (actionId === 'read') return vault === 'work' ? structuredClone(workNote) : structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
      return {}
    }

    await withNotesMounted({
      locale: 'en',
      hostedSidebar: true,
      onAction: handleAction,
    }, {}, async ({ stageHost, sidebarSlot, getParams }) => {
      await clickAndSettle(findCardMain(stageHost, 'Vault Overview'))
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)
      assert.equal(stageHost.querySelector('.helmx-tab-strip-item')!.classList.contains('is-preview'), false)

      await actClick(stageHost.querySelector('.notes-list-tab-btn'))
      await flushAct(1)
      assert.equal(getParams()['path'], undefined)
      await clickAndSettle(findCardMain(stageHost, 'Quick Architecture Idea'))
      const labels = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].map((el) => el.textContent ?? '')
      assert.equal(labels.length, 2)
      assert.ok(labels.some((t) => t.includes('Vault Overview')) && labels.some((t) => t.includes('Quick Architecture Idea')))

      await clickAndSettle(findSidebarFile(sidebarSlot!, 'Linked Guide'))
      const items = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(items.length, 3)
      assert.equal(items[2]!.classList.contains('is-preview'), false)
    })

    await withNotesMounted({
      locale: 'en',
      hostedSidebar: true,
      onAction: handleAction,
    }, {}, async ({ stageHost, getParams }) => {
      await settle()
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 0)
      assert.equal(getParams()['path'], undefined)
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, onAction: handleAction },
      { vault: 'work', path: 'spec.md' },
      async ({ stageHost }) => {
        await settle()
        const workItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
        assert.equal(workItems.length, 1)
        assert.ok((workItems[0]!.textContent ?? '').includes('Work Spec'))
        assert.equal(workItems[0]!.classList.contains('is-preview'), false)
      },
    )

    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 860px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
    window.sessionStorage.clear()
    window.localStorage.clear()
    try {
      await withNotesMounted({
        locale: 'en',
        hostedSidebar: true,
        onAction: handleAction,
      }, {}, async ({ stageHost, sidebarSlot }) => {
        await expandSidebarDir(sidebarSlot!, 'topics')
        await actClick(findSidebarFile(sidebarSlot!, 'Vault Overview'))
        await flushMacrotask()
        await clickAndSettle(findSidebarFile(sidebarSlot!, 'Linked Guide'))
        const mobileTabs = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
        assert.equal(mobileTabs.length, 2)
        assert.equal(mobileTabs[0]!.classList.contains('is-preview'), false)
        assert.equal(mobileTabs[1]!.classList.contains('is-preview'), false)
      })
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  test('SSR renderToString: renders safely without browser DOM globals', () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({ locale: 'zh-CN', onAction: () => SAMPLE_INDEX })
    const html = renderToString(
      e(
        PluginClientHostContext.Provider,
        { value: harness.port },
        e(
          PluginClientContext.Provider,
          { value: harness.ctx },
          e(getNotesComponents().NotesLibraryScreen, {
            pluginId: 'builtin:notes',
            screenId: 'library',
            isSplit: false,
            params: {},
            setParams: () => {},
            inlineDrawer: true,
          }),
        ),
      ),
    )
    assert.ok(html.includes('笔记库') && html.includes('笔记助手') && html.includes('正在加载笔记库...'))
    assert.equal(EMOJI_RE.test(html), false)
  })

  test('Sidebar folder CRUD (create/rename/delete with 409 folder_not_empty non-.md guard) & file rename/move dialogs', async () => {
    const mem = createNotesMemoryActions({
      onAction: (actionId, input, store) => {
        if (actionId === 'create_folder') {
          const p = String(input['path'] ?? '')
          mem.indexData.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] })
          return { path: p, created: true }
        }
        if (actionId === 'rename_folder') {
          const oldPath = String(input['path'] ?? '')
          const newPath = String(input['newPath'] ?? '')
          for (const node of mem.indexData.tree) {
            if (node.kind === 'dir' && node.path === oldPath) {
              node.name = newPath
              node.path = newPath
              for (const child of node.children ?? []) child.path = `${newPath}${child.path.slice(oldPath.length)}`
            }
          }
          const movedNotes: Array<{ oldPath: string; path: string }> = []
          for (const n of mem.indexData.notes) {
            if (n.path.startsWith(`${oldPath}/`)) {
              const prevPath = n.path
              n.path = `${newPath}${prevPath.slice(oldPath.length)}`
              n.folder = newPath
              movedNotes.push({ oldPath: prevPath, path: n.path })
              const doc = store[prevPath]
              if (doc) {
                delete store[prevPath]
                store[n.path] = { ...doc, path: n.path }
              }
            }
          }
          return { oldPath, path: newPath, movedNotes, updatedLinks: [] }
        }
        if (actionId === 'delete_folder') {
          const p = String(input['path'] ?? '')
          const recursive = input['recursive'] === true
          if (p === 'reading' && !recursive) {
            throw Object.assign(new Error('folder not empty'), {
              code: 'folder_not_empty',
              status: 409,
              details: { path: 'reading', noteCount: 0, otherFileCount: 2 },
            })
          }
          mem.indexData.tree = mem.indexData.tree.filter((n) => n.path !== p)
          return {
            path: p,
            deleted: true,
            deletedNotes: [],
            deletedOtherFiles: recursive ? 2 : 0,
            deletedAssets: [],
            retainedAssets: [],
          }
        }
        return undefined
      },
      onRename: (input, store) => {
        const oldPath = String(input['path'] ?? '')
        const newPath = typeof input['newPath'] === 'string' ? input['newPath'] : `guides/${String(input['title'] ?? '')}.md`
        const title = (newPath.split('/').at(-1) ?? newPath).replace(/\.md$/i, '')
        const prev = store[oldPath]!
        delete store[oldPath]
        store[newPath] = { ...prev, path: newPath, title }
        return {
          oldPath,
          path: newPath,
          title,
          updatedLinks: [],
          sha256: prev.sha256,
          modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
          size: prev.content.length,
        }
      },
    })
    mem.indexData.tree.push({ name: 'reading', path: 'reading', kind: 'dir', count: 0, children: [] })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, sidebarSlot, getParams, harness }) => {
        await actClick(sidebarSlot!.querySelector('button[aria-label="New folder"]'))
        const folderInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement
        await actType(folderInput, 'assets')
        await actClick(buttonByText(stageHost, 'Create'))
        assert.ok((stageHost.textContent ?? '').includes('reserved'))
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create_folder').length, 0)

        await actType(folderInput, 'archive')
        await clickAndSettle(buttonByText(stageHost, 'Create'))
        assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'create_folder')?.input, { path: 'archive' })

        await openDropdownMenu(sidebarSlot!.querySelector('button[aria-label="Folder actions for topics"]') as HTMLButtonElement)
        await clickMenuItemByText(stageHost, 'Rename / Move')
        const renameFolderInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement
        assert.equal(renameFolderInput.value, 'topics')
        await actType(renameFolderInput, 'guides')
        await clickAndSettle(buttonByText(stageHost, 'Save'))
        assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename_folder')?.input, {
          path: 'topics',
          newPath: 'guides',
        })
        assert.equal(getParams()['path'], 'guides/overview.md')

        await openDropdownMenu(sidebarSlot!.querySelector('button[aria-label="Folder actions for reading"]') as HTMLButtonElement)
        await clickMenuItemByText(stageHost, 'Delete folder')
        await settle()
        assert.ok((stageHost.textContent ?? '').includes('2 non-note file(s)'))
        await clickAndSettle(buttonByText(stageHost, 'Delete'))
        const deleteFolderCalls = harness.logs.actions.filter((a) => a.actionId === 'delete_folder')
        assert.equal(deleteFolderCalls.length, 2)
        assert.deepEqual(deleteFolderCalls[0]!.input, { path: 'reading' })
        assert.deepEqual(deleteFolderCalls[1]!.input, { path: 'reading', recursive: true })
      },
    )
  })

  test('NoteStreamView cards render multi-line preview and expose right-side `...` dropdown (rename, move, delete)', async () => {
    const mem = createNotesMemoryActions({
      onAction: (actionId, input, store) => {
        if (actionId === 'list_assets') return { assets: [], complete: true }
        if (actionId === 'delete') {
          const p = String(input['path'] ?? '')
          delete store[p]
          mem.indexData.notes = mem.indexData.notes.filter((n) => n.path !== p)
          return { path: p, deleted: true, deletedAssets: [], retainedAssets: [] }
        }
        return undefined
      },
      onRename: (input, store) => {
        const oldPath = String(input['path'] ?? '')
        const titleInput = typeof input['title'] === 'string' ? input['title'].trim() : ''
        const newPathInput = typeof input['newPath'] === 'string' ? input['newPath'].trim() : ''
        const targetPath =
          newPathInput !== ''
            ? newPathInput
            : `${oldPath.includes('/') ? `${oldPath.slice(0, oldPath.lastIndexOf('/'))}/` : ''}${titleInput}.md`
        const nextTitle = titleInput !== '' ? titleInput : (targetPath.split('/').at(-1) ?? targetPath).replace(
          /\.md$/i,
          '',
        )
        const nextFolder = targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/')) : ''
        const prevDoc = store[oldPath]
        if (prevDoc !== undefined) {
          delete store[oldPath]
          store[targetPath] = { ...prevDoc, path: targetPath, title: nextTitle }
        }
        mem.indexData.notes = mem.indexData.notes.map((n) =>
          n.path === oldPath ? { ...n, path: targetPath, title: nextTitle, folder: nextFolder } : n,
        )
        return {
          vault: 'default',
          oldPath,
          path: targetPath,
          title: nextTitle,
          target: `screen:builtin:notes/library?path=${encodeURIComponent(targetPath)}`,
          updatedLinks: [],
          sha256: prevDoc?.sha256 ?? 'sha-renamed',
          modifiedAt: MODIFIED_IDEA_MS + 1000,
          size: prevDoc?.size ?? 42,
        }
      },
    })
    mem.indexData.notes = mem.indexData.notes.map((n) =>
      n.path === 'inbox/2026-04/20260412-1030-idea.md'
        ? {
            ...n,
            preview: [
              'Line one **summary** with [spec](./spec.md).',
              '',
              '- Bullet item A',
              '- [x] Done item B',
              '',
              '| Col | Val |',
              '| --- | ---: |',
              '| Alpha | 42 |',
            ].join('\n'),
          }
        : n.path === 'topics/linked.md'
          ? {
              ...n,
              preview: [
                '| 1 | 2 | 3 |',
                '| :- | :- | :- |',
                '| 王 | | |',
                '| 啊 | | |',
                '',
                '> [!TIP]',
                '> 1',
              ].join('\n'),
            }
          : n,
    )

    await withNotesMounted({ onAction: mem.onAction }, {}, async ({ stageHost, getParams, harness }) => {
      const ideaCard = findCard(stageHost, 'Quick Architecture Idea')
      const ideaPreview = ideaCard.querySelector('.notes-card-preview') as HTMLElement
      assert.ok(ideaPreview !== null)
      assert.equal(ideaPreview.querySelector('strong')?.textContent, 'summary')
      assert.equal(ideaPreview.querySelector('.notes-card-md-link')?.textContent, 'spec')
      assert.equal(ideaPreview.querySelectorAll('ul li').length, 2)
      assert.equal(ideaPreview.querySelector('.notes-card-md-check')?.getAttribute('data-checked'), 'true')
      assert.equal(ideaPreview.querySelectorAll('table thead th').length, 2)
      assert.equal(ideaPreview.querySelectorAll('table tbody td')[1]?.textContent, '42')
      // Non-interactive preview guarantee: zero nested links, buttons, or tab stops inside card preview
      assert.equal(ideaPreview.querySelectorAll('a, button, input, [tabindex]').length, 0)

      // Milkdown 1-dash delimiter table (`| :- | :- | :- |`) with empty cells renders as a real table + tip alert
      const linkedCard = findCard(stageHost, 'Linked Guide')
      const linkedPreview = linkedCard.querySelector('.notes-card-preview') as HTMLElement
      assert.ok(linkedPreview !== null)
      assert.deepEqual(
        [...linkedPreview.querySelectorAll('table thead th')].map((el) => el.textContent),
        ['1', '2', '3'],
      )
      assert.equal(linkedPreview.querySelectorAll('table tbody tr').length, 2)
      assert.deepEqual(
        [...linkedPreview.querySelectorAll('table tbody tr')[0]!.querySelectorAll('td')].map((el) => el.textContent),
        ['王', '\u00A0', '\u00A0'],
      )
      assert.ok(linkedPreview.querySelector('.notes-card-md-quote--tip') !== null)
      assert.ok((findCard(stageHost, 'Vault Overview').querySelector('.notes-card-preview')?.textContent ?? '').includes('Read the linked guide'))

      const ideaMainBtn = ideaCard.querySelector('.notes-card-main') as HTMLButtonElement
      const ideaMoreBtn = ideaCard.querySelector('.notes-card-more-btn') as HTMLButtonElement
      const ideaTimeEl = ideaCard.querySelector('.notes-card-time') as HTMLElement
      assert.equal(ideaMainBtn.contains(ideaMoreBtn), false)
      assert.equal(ideaMainBtn.contains(ideaTimeEl), false)
      assert.equal(ideaMoreBtn.getAttribute('tabindex'), '-1')

      // Only clicking the title button opens the note; clicking card surface, preview, or timestamp does not navigate
      await actClick(ideaCard)
      await actClick(ideaPreview)
      await actClick(ideaTimeEl)
      await flushAct(1)
      assert.equal(getParams()['path'], undefined)

      ideaMainBtn.focus()
      await actKey(ideaMainBtn, 'ArrowRight')
      assert.ok(document.activeElement === ideaMoreBtn)
      await actKey(ideaMoreBtn, 'ArrowLeft')
      assert.ok(document.activeElement === ideaMainBtn)

      await openDropdownMenu(ideaMoreBtn)
      assert.equal(getParams()['path'], undefined)
      await clickMenuItemByText(stageHost, 'Rename')
      const renameInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement
      assert.equal(renameInput.value, 'Quick Architecture Idea')
      await actType(renameInput, 'Refined Idea')
      await clickAndSettle(buttonByText(stageHost, 'Save'))
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, {
        path: 'inbox/2026-04/20260412-1030-idea.md',
        title: 'Refined Idea',
      })

      await openDropdownMenu(findCard(stageHost, 'Refined Idea').querySelector('.notes-card-more-btn') as HTMLButtonElement)
      await clickMenuItemByText(stageHost, 'Move to...')
      const topicsOption = [...stageHost.querySelectorAll('.notes-move-folder-option')].find((el) =>
        (el.textContent ?? '').includes('topics'),
      )
      await actClick(topicsOption)
      await clickAndSettle(buttonByText(stageHost, 'Move'))
      const renameCalls = harness.logs.actions.filter((a) => a.actionId === 'rename')
      assert.equal(renameCalls.length, 2)
      assert.deepEqual(
        renameCalls[1]!.input,
        { path: 'inbox/2026-04/Refined Idea.md', newPath: 'topics/Refined Idea.md' },
      )

      await openDropdownMenu(findCard(stageHost, 'Refined Idea').querySelector('.notes-card-more-btn') as HTMLButtonElement)
      await clickMenuItemByText(stageHost, 'Delete')
      await settle()
      assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      await clickAndSettle(buttonByText(stageHost, 'Delete'))
      assert.deepEqual(
        harness.logs.actions.find((a) => a.actionId === 'delete')?.input,
        { path: 'topics/Refined Idea.md' },
      )
    })
  })

  test('NoteStreamView header SearchBox syncs with sidebar, supplements deep-body FTS5 hits with snippets without reordering, and powers cross-folder rescue', async () => {
    const mem = createNotesMemoryActions({
      onAction: (actionId, input) => {
        if (actionId !== 'search') return undefined
        const q = String(input['query'] ?? '').toLowerCase()
        return q === 'deepsecretphrase'
          ? {
              hits: [
                {
                  vault: 'default',
                  nodeId: 'local',
                  path: 'topics/linked.md',
                  target: 'screen:builtin:notes/library?path=topics%2Flinked.md',
                  title: 'Linked Guide',
                  tags: ['guide'],
                  excerpt: 'Arrived via relative Markdown link.',
                  snippet: '...paragraph 30 mentions deepsecretphrase in full detail...',
                  modifiedAt: MODIFIED_LINKED_MS,
                  score: 95,
                },
              ],
              hasMore: false,
            }
          : { hits: [], hasMore: false }
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, onAction: mem.onAction },
      { folder: 'inbox/2026-04' },
      async ({ stageHost, sidebarSlot, getParams }) => {
        const streamSearch = stageHost.querySelector('.notes-stream-search input[type="text"]') as HTMLInputElement
        const sidebarSearch = sidebarSlot?.querySelector('.notes-sidebar-search input[type="text"]') as HTMLInputElement
        assert.ok(streamSearch !== null && sidebarSearch !== null)

        await actType(streamSearch, 'deepsecretphrase')
        assert.equal(sidebarSearch.value, 'deepsecretphrase')
        await waitForCondition(() => (stageHost.textContent ?? '').includes('View 1 match in All Notes'), 2000)
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 0)

        await clickAndSettle(buttonByText(stageHost, 'View 1 match in All Notes'))
        assert.equal(getParams()['folder'], undefined)
        assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)
        const matchedCard = stageHost.querySelector('.notes-card') as HTMLElement
        assert.ok((matchedCard.querySelector('.notes-card-title')?.textContent ?? '').includes('Linked Guide'))
        assert.equal(
          matchedCard.querySelector('.notes-card-excerpt')?.textContent,
          '...paragraph 30 mentions deepsecretphrase in full detail...',
        )
      },
    )
  })
})
