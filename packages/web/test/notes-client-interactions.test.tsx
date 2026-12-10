/**
 * `builtin:notes` client DOM tests — stream, sidebar portal, multi-note tabs, reader/editor, attachments, search, refresh, and SSR.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { UiStateProvider, UiStateStore } from '@helmx/ui'
import { PluginClientContext, PluginClientHostContext, ScreenParamsContext } from '@helmx/plugin-client'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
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
  getWysiwygBody,
  setWysiwygBody,
  waitForProseMirror,
} from './helpers/notes-client-harness.js'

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

  test('Unified stream: zero Emoji/native controls/nested buttons/ScreenToolbar/MasterDetail, on-demand TabStrip, compact dates, relative folder hide, and Tags Popover', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      conversations: [],
      onAction: (actionId) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { host, stageHost, sidebarSlot } = mounted
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false, 'must render zero Emoji')
      assert.equal(host.querySelectorAll('select').length, 0, 'must render zero native <select>')
      assert.equal(host.querySelectorAll('input[type="search"]').length, 0, 'must render zero <input type="search">')
      assert.equal(host.querySelectorAll('button button').length, 0, 'must render zero nested <button>')
      assert.equal(host.querySelectorAll('.screen-toolbar').length, 0, 'must not render legacy <ScreenToolbar>')
      assert.equal(host.querySelectorAll('.helmx-master-detail').length, 0, 'must not render nested <MasterDetail>')
      assert.ok(sidebarSlot !== null && sidebarSlot.querySelector('.notes-sidebar-inner') !== null, 'primary screen must portal NotesSidebar into host sidebarSlot')
      assert.ok(stageHost.querySelector('.notes-folders-popover-trigger') === null, 'hosted primary screen must not render split Folders popover trigger')
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'pure list view must hide TabStrip until a note tab opens')
      assert.ok(stageHost.querySelector('.notes-tag-bar') === null, 'legacy multi-row .notes-tag-bar must be removed')
      assert.ok(host.querySelector('button[aria-label="Refresh"]') !== null, 'Refresh must be an IconButton')

      // Topbar CTA opens agent:notes in split pane when no notes conversation exists yet
      const assistantBtn = buttonByText(host, 'Assistant')
      assert.equal(assistantBtn.getAttribute('aria-label'), 'Open Notes Assistant')
      await act(async () => {
        assistantBtn.click()
      })
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])

      // All Notes stream shows mixed inbox/ + topics/ cards ordered by modifiedAt desc
      const titles = [...stageHost.querySelectorAll('.notes-card-title')].map((el) => el.textContent)
      assert.deepEqual(titles, [
        'Vault Overview',
        'Quick Architecture Idea',
        'Linked Guide',
        'Reading Clipping',
      ])

      // Card timestamp displays compact modifiedAt (NOT older capturedAt), with full timestamp in title
      const ideaCard = [...stageHost.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      )
      assert.ok(ideaCard !== undefined)
      const ideaCardTimeEl = ideaCard.querySelector('.notes-card-time') as HTMLElement | null
      assert.ok(ideaCardTimeEl !== null)
      assert.equal(ideaCardTimeEl.textContent ?? '', formatExpectedShortDate(MODIFIED_IDEA_MS))
      assert.equal(ideaCardTimeEl.getAttribute('title'), formatExpectedLocalMinute(MODIFIED_IDEA_MS))
      assert.notEqual(ideaCardTimeEl.textContent ?? '', formatExpectedShortDate(Date.parse(CAPTURED_IDEA_ISO)))

      // Sibling folder badge click drills into inbox/2026-04 (replace, no push: true)
      const folderBadge = ideaCard.querySelector('.notes-card-folder') as HTMLButtonElement | null
      assert.ok(folderBadge !== null, 'card must expose sibling folder badge button')
      assert.equal(folderBadge.textContent?.trim(), 'inbox/2026-04')
      await act(async () => {
        folderBadge.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], 'inbox/2026-04')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, undefined, 'folder update must use replace')

      // Inside inbox/2026-04, redundant folder badges on cards are hidden & TabStrip stays hidden
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null)
      assert.equal(stageHost.querySelectorAll('.notes-card-folder').length, 0, 'cards inside active folder must omit redundant folder badge')

      // Tag filter Popover is dynamically scoped to inbox/2026-04 (arch, helmx, reading; NO guide!)
      const tagTrigger = stageHost.querySelector('.notes-tag-popover-trigger') as HTMLButtonElement | null
      assert.ok(tagTrigger !== null, 'single-row stream header must render Tags filter trigger')
      await act(async () => {
        tagTrigger.click()
      })
      await act(async () => {})
      const tagPopover = stageHost.querySelector('.notes-tag-popover')
      assert.ok(tagPopover !== null, 'clicking Tags opens .notes-tag-popover')
      const tagPopoverLabels = [...tagPopover.querySelectorAll('.popover-item')].map((el) => el.textContent ?? '')
      assert.ok(tagPopoverLabels.some((label) => label.includes('#arch')))
      assert.ok(tagPopoverLabels.some((label) => label.includes('#reading')))
      assert.equal(
        tagPopoverLabels.some((label) => label.includes('#guide')),
        false,
        'tag popover items must be scoped to active folder only',
      )

      // Selecting #reading from Popover updates URL `tag` via replace, shows active tag chip, and filters cards
      const readingItem = [...tagPopover.querySelectorAll('.popover-item')].find((el) =>
        (el.textContent ?? '').includes('#reading'),
      ) as HTMLButtonElement | undefined
      assert.ok(readingItem !== undefined)
      await act(async () => {
        readingItem.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['tag'], 'reading')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, undefined, 'tag update must use replace')
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)
      assert.ok((stageHost.querySelector('.notes-active-tag-chip')?.textContent ?? '').includes('#reading'))

      // Clearing tag chip resets tag filter; clicking card #tag applies tag filter directly
      const clearChipBtn = stageHost.querySelector('button[aria-label="Clear tag filter"]') as HTMLButtonElement | null
      assert.ok(clearChipBtn !== null)
      await act(async () => {
        clearChipBtn.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['tag'], undefined)
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 2)

      const archCardTag = [...stageHost.querySelectorAll('.notes-card-tag')].find((el) =>
        (el.textContent ?? '').includes('#arch'),
      ) as HTMLButtonElement | undefined
      assert.ok(archCardTag !== undefined)
      await act(async () => {
        archCardTag.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['tag'], 'arch')
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)

      // Clicking All Notes in stream subfolder breadcrumb resets folder
      const breadcrumbAllBtn = stageHost.querySelector('.notes-stream-breadcrumb .notes-breadcrumb-btn') as HTMLButtonElement | null
      assert.ok(breadcrumbAllBtn !== null)
      await act(async () => {
        breadcrumbAllBtn.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('Screen sidebar Portal takeover: collapsed-by-default tree, iconless file rows, data-sidebar-nav-close mobile gating, roving arrow nav, and split-pane Folders Popover fallback', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const primaryHarness = createHarness({
      locale: 'zh-CN',
      hostedSidebar: true,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mountedPrimary = await primaryHarness.mount({})
    try {
      const { sidebarSlot } = mountedPrimary
      assert.ok(sidebarSlot !== null)
      assert.ok(primaryHarness.logs.sidebarClaims.some((c) => c.claimed === true && c.label === '笔记库'))
      assert.equal(sidebarSlot.querySelectorAll('button button').length, 0, 'sidebar must have zero nested <button>')

      // SearchBox moved into top of NotesSidebar with exact placeholder
      const searchInput = sidebarSlot.querySelector('input[type="text"]') as HTMLInputElement | null
      assert.ok(searchInput !== null)
      assert.equal(searchInput.placeholder, '筛选当前笔记库...')

      // Navigation buttons carry data-sidebar-nav-close="true"; chevron MUST NOT!
      const allNotesBtn = sidebarSlot.querySelector('.notes-all-notes-btn') as HTMLButtonElement | null
      assert.ok(allNotesBtn !== null)
      assert.equal(allNotesBtn.getAttribute('data-sidebar-nav-close'), 'true')

      const topicsRow = [...sidebarSlot.querySelectorAll('.notes-tree-dir-row')].find((row) =>
        (row.querySelector('.notes-tree-label')?.textContent ?? '') === 'topics',
      )
      assert.ok(topicsRow !== undefined)
      const topicsChevron = topicsRow.querySelector('.notes-tree-chevron') as HTMLButtonElement | null
      const topicsLabelBtn = topicsRow.querySelector('.notes-tree-dir-btn') as HTMLButtonElement | null
      assert.ok(topicsChevron !== null && topicsLabelBtn !== null)
      assert.equal(topicsChevron.getAttribute('data-sidebar-nav-close'), null, 'folder chevron MUST NEVER carry data-sidebar-nav-close')
      assert.equal(topicsLabelBtn.getAttribute('data-sidebar-nav-close'), 'true')

      // Folders start collapsed by default!
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'false', 'folders must start collapsed by default')
      assert.equal(sidebarSlot.querySelectorAll('.notes-tree-file').length, 0, 'collapsed tree hides file leaves initially')

      // Clicking chevron expands topics WITHOUT triggering mobile close or changing folder
      const closesBeforeChevron = primaryHarness.logs.mobileCloses
      await act(async () => {
        topicsChevron.click()
      })
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true')
      assert.equal(primaryHarness.logs.mobileCloses, closesBeforeChevron, 'chevron toggle must NOT close mobile drawer')
      assert.equal(mountedPrimary.getParams()['folder'], undefined)

      // Clicking chevron again collapses topics WITHOUT triggering mobile close
      await act(async () => {
        topicsChevron.click()
      })
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'false')
      assert.equal(primaryHarness.logs.mobileCloses, closesBeforeChevron)

      // Clicking collapsed folder label selects + auto-expands AND fires mobile close
      await act(async () => {
        topicsLabelBtn.click()
      })
      await act(async () => {})
      assert.equal(mountedPrimary.getParams()['folder'], 'topics')
      assert.equal(topicsChevron.getAttribute('aria-expanded'), 'true')
      assert.equal(primaryHarness.logs.mobileCloses, closesBeforeChevron + 1, 'folder selection closes mobile drawer')

      // File rows carry data-sidebar-nav-close="true" and omit file icons for clean titles
      const fileBtn = sidebarSlot.querySelector('.notes-tree-file') as HTMLButtonElement | null
      assert.ok(fileBtn !== null)
      assert.equal(fileBtn.getAttribute('data-sidebar-nav-close'), 'true')
      assert.ok(fileBtn.querySelector('svg') === null, 'sidebar file row must omit icon to preserve title width')

      // Keyboard ArrowDown / ArrowUp roves focus across visible nav items
      const navItems = [...sidebarSlot.querySelectorAll('.notes-nav-item')] as HTMLElement[]
      assert.ok(navItems.length >= 3)
      await act(async () => {
        navItems[0]!.focus()
        navItems[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      })
      assert.ok(document.activeElement === navItems[1], 'ArrowDown moves focus to next visible sidebar item')
      await act(async () => {
        navItems[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
      })
      assert.ok(document.activeElement === navItems[0], 'ArrowUp moves focus back to previous visible sidebar item')
    } finally {
      mountedPrimary.unmount()
    }
    assert.equal(primaryHarness.logs.sidebarClaims.at(-1)?.claimed, false, 'unmount releases host sidebar claim')

    // Split-pane fallback (`isSplit: true`, `hostedSidebar: false`): Folders Popover inside stream header when TabStrip is hidden!
    const splitHarness = createHarness({
      locale: 'zh-CN',
      isSplit: true,
      hostedSidebar: false,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })
    const mountedSplit = await splitHarness.mount({})
    try {
      const { stageHost } = mountedSplit
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'split list mode without open note tabs hides TabStrip')
      const foldersBtn = stageHost.querySelector('.notes-stream-header .notes-folders-popover-trigger') as HTMLButtonElement | null
      assert.ok(foldersBtn !== null, 'split-pane list mode must render Folders Popover trigger inside stream header')
      assert.ok(stageHost.querySelector('.notes-sidebar-inner') === null, 'popover starts closed')

      await act(async () => {
        foldersBtn.click()
      })
      await act(async () => {})
      const popSidebar = stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner')
      assert.ok(popSidebar !== null, 'clicking Folders opens NotesSidebar inside Popover')

      // Clicking chevron inside Popover keeps Popover open
      const popChevron = popSidebar.querySelector('.notes-tree-chevron') as HTMLButtonElement | null
      assert.ok(popChevron !== null)
      await act(async () => {
        popChevron.click()
      })
      assert.ok(stageHost.querySelector('.notes-folders-popover .notes-sidebar-inner') !== null, 'chevron toggle keeps split Popover open')

      // Clicking a folder selects it AND closes the Popover
      const topicsBtn = [...popSidebar.querySelectorAll('.notes-tree-dir-btn')].find((el) =>
        (el.textContent ?? '').includes('topics'),
      ) as HTMLButtonElement | undefined
      assert.ok(topicsBtn !== undefined)
      await act(async () => {
        topicsBtn.click()
      })
      await act(async () => {})
      assert.equal(mountedSplit.getParams()['folder'], 'topics')
      assert.ok(stageHost.querySelector('.notes-folders-popover') === null, 'navigating inside split Popover auto-closes it')

      // Opening a note in split mode mounts TabStrip with Folders Popover inside its leading slot
      const splitCard = stageHost.querySelector('.notes-card-main') as HTMLButtonElement | null
      assert.ok(splitCard !== null)
      await act(async () => {
        splitCard.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-leading .notes-folders-popover-trigger') !== null,
        'split mode with open note tab renders Folders Popover trigger inside TabStrip leading slot',
      )
    } finally {
      mountedSplit.unmount()
    }
  })

  test('Multi-Note TabStrip + Activity keep-alive: on-demand TabStrip, preview vs pinned, switching preserves dirty draft & Undo/Redo, dirty close ConfirmDialog, localStorage primary-only & pruning', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    let indexData = structuredClone(SAMPLE_INDEX)
    let failSaveOnClose = false
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      editorLoader: createDomWysiwygLoader(editorCounters),
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') {
          if (failSaveOnClose) {
            throw new Error('save blocked on close')
          }
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          return { path: p, content, sha256: 'sha-saved-tab', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { stageHost, sidebarSlot } = mounted
      assert.ok(sidebarSlot !== null)
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'TabStrip is hidden before any note opens')

      // 1. Expand `topics` folder in desktop sidebar: single-click opens pinned tab directly (no fixed list tab)
      const topicsToggleBtn = [...sidebarSlot.querySelectorAll('.notes-tree-chevron')].find((el) =>
        (el.getAttribute('aria-label') ?? '').includes('topics'),
      ) as HTMLButtonElement
      assert.ok(topicsToggleBtn !== undefined)
      await act(async () => {
        topicsToggleBtn.click()
      })
      const initialOverviewSidebarBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        initialOverviewSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      let tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(tabItems.length, 1, 'TabStrip holds only open note tabs (no fixed list pseudo-tab)')
      assert.ok(stageHost.querySelector('.notes-list-tab-btn') !== null, 'leading 28px list toggle button renders')
      assert.equal(tabItems[0]!.classList.contains('is-preview'), false, 'desktop sidebar single-click opens pinned tab directly')
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')

      // Single-click Linked Guide from desktop sidebar opens a SECOND pinned tab without replacing Vault Overview
      const linkedSidebarBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement
      await act(async () => {
        linkedSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(tabItems.length, 2, 'desktop sidebar single-click accumulates pinned note tabs without silently replacing')
      assert.ok((tabItems[1]!.textContent ?? '').includes('Linked Guide'))
      assert.equal(tabItems[1]!.classList.contains('is-preview'), false)

      // 2. Switch back to Vault Overview via sidebar -> stays 2 tabs; clicking Edit mounts Milkdown once
      const overviewSidebarBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)

      // Enter Edit mode on Vault Overview -> auto-pins tab & mounts Milkdown once
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.equal(editorCounters.mounts, 1)
      const overviewTabAfterEdit = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      )!
      assert.equal(overviewTabAfterEdit.classList.contains('is-preview'), false, 'entering Edit mode auto-pins tab')

      // Mutate in WYSIWYG via Bold button -> marks tab dirty & arms beforeunload guard
      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      const getOverviewTabItem = () =>
        [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
          (el.textContent ?? '').includes('Vault Overview'),
        )!
      assert.equal(getOverviewTabItem().classList.contains('is-dirty'), true)
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Unsaved'))
      assert.equal(buttonByText(stageHost, 'Done').disabled, false)

      const unloadEv = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(unloadEv)
      assert.equal(unloadEv.defaultPrevented, true, 'dirty tab must arm beforeunload guard')

      // 3. Switch to Linked Guide tab (and back to Vault Overview) -> NO confirm dialog, Milkdown stays alive & Undo still works!
      // Keep failSaveOnClose true before leaving so the draft stays dirty across tab switch for Undo verification
      failSaveOnClose = true
      const linkedTabBtn = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement
      await act(async () => {
        linkedTabBtn.click()
      })
      await act(async () => {})
      assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false, 'switching tabs must NEVER prompt dirty confirm dialog')
      assert.equal(mounted.getParams()['path'], 'topics/linked.md', 'URL hash stores ONLY active note path')
      assert.equal(editorCounters.destroys, 0, 'hidden <Activity> keeps dirty Milkdown instance alive')

      // Switch back to Vault Overview -> exact same Milkdown instance, still dirty, Undo restores clean state!
      const overviewTabBtn = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewTabBtn.click()
      })
      await act(async () => {})
      assert.equal(editorCounters.mounts, 1, 'returning to kept-alive tab must NOT re-mount Milkdown')
      assert.equal(getOverviewTabItem().classList.contains('is-dirty'), true, 'dirty draft preserved across tab switch')

      const undoBtn = stageHost.querySelector('button[aria-label="Undo"]') as HTMLButtonElement
      await act(async () => {
        undoBtn.click()
      })
      assert.equal(getOverviewTabItem().classList.contains('is-dirty'), false, 'Milkdown Undo history preserved across <Activity> hide/show')
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null)

      // Re-apply Redo so tab is dirty again before testing dirty-close ConfirmDialog
      const redoBtn = stageHost.querySelector('button[aria-label="Redo"]') as HTMLButtonElement
      await act(async () => {
        redoBtn.click()
      })
      assert.equal(getOverviewTabItem().classList.contains('is-dirty'), true)

      // 4. Closing clean tab (`Linked Guide`) closes immediately without dialog
      const linkedTabItem = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      )!
      const linkedCloseBtn = linkedTabItem.querySelector('.helmx-tab-strip-close') as HTMLButtonElement
      await act(async () => {
        linkedCloseBtn.click()
      })
      await act(async () => {})
      assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false)
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)

      // 5. Closing dirty tab (`Vault Overview`) prompts ConfirmDialog danger; cancelling keeps draft, confirming closes & destroys editor!
      const overviewTabItem = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      )!
      const overviewCloseBtn = overviewTabItem.querySelector('.helmx-tab-strip-close') as HTMLButtonElement
      await act(async () => {
        overviewCloseBtn.click()
      })
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))

      await act(async () => {
        buttonByText(stageHost, 'Keep editing').click()
      })
      await act(async () => {})
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)
      assert.equal(editorCounters.destroys, 0)

      await act(async () => {
        overviewCloseBtn.click()
      })
      await act(async () => {})
      await act(async () => {
        buttonByText(stageHost, 'Discard changes').click()
      })
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'closing last note tab hides TabStrip and returns to list view')
      assert.equal(mounted.getParams()['path'], undefined)
      assert.equal(editorCounters.destroys, 1, 'closing dirty tab destroys its Milkdown instance cleanly')
    } finally {
      mounted.unmount()
    }

    // 6. Pruning after index refresh protects a dirty tab even if removed on disk
    indexData = {
      ...structuredClone(SAMPLE_INDEX),
      notes: SAMPLE_INDEX.notes.filter((n) => n.path !== 'topics/overview.md'),
    }
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const dirtyPruneHarness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') {
          return harness.logs.actions.length > 0 && dirtyPruneFlag
            ? structuredClone(indexData)
            : structuredClone(SAMPLE_INDEX)
        }
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })
    let dirtyPruneFlag = false
    const mountedDirtyPrune = await dirtyPruneHarness.mount({ path: 'topics/overview.md' })
    try {
      await act(async () => {
        buttonByText(mountedDirtyPrune.stageHost, 'Edit').click()
      })
      await waitForProseMirror(mountedDirtyPrune.stageHost)
      const boldBtn = mountedDirtyPrune.stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      dirtyPruneFlag = true
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [] })
      await mountedDirtyPrune.rerender()
      assert.equal(
        mountedDirtyPrune.stageHost.querySelectorAll('.helmx-tab-strip-item').length,
        1,
        'dirty tab must survive index pruning',
      )
    } finally {
      mountedDirtyPrune.unmount()
    }
  })

  test('Incremental rendering: renders 30 cards initially, auto-loads via IntersectionObserver, and loads remaining batches on Show more', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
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
      readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        this.callback = cb
        observerCallbacks.push(cb)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = MockIntersectionObserver

    const harness = createHarness({
      locale: 'zh-CN',
      hostedSidebar: true,
      onAction: (actionId) => (actionId === 'index' ? bigIndex : {}),
    })
    const mounted = await harness.mount({})
    try {
      const { stageHost } = mounted
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 30, 'should render initial batch of 30 cards')
      assert.ok(observerCallbacks.length >= 1, 'should attach IntersectionObserver to load-more sentinel')

      // Trigger sentinel intersection -> auto-loads next batch of 30 (30 -> 60)
      await act(async () => {
        observerCallbacks.at(-1)!([{ isIntersecting: true }])
      })
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 60, 'IntersectionObserver should auto-load next 30 cards')

      // Manual button fallback still loads next batch (60 -> 90 -> 95)
      const moreBtn1 = buttonByText(stageHost, '显示更多 (剩余 35 条)')
      await act(async () => {
        moreBtn1.click()
      })
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 90)
      const moreBtn2 = buttonByText(stageHost, '显示更多 (剩余 5 条)')
      await act(async () => {
        moreBtn2.click()
      })
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 95, 'clicking Show more should render all 95 cards')
      assert.ok(stageHost.querySelector('.notes-stream-more') === null, 'Show more button disappears when all cards shown')
    } finally {
      mounted.unmount()
      ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = prevObserver
    }
  })

  test('Reader & Editor: minimal paper header, duplicate H1 dedup, clickable reader tags, ... note menu (copy path/reload/delete), collapsible raw record, CAS save & 409 conflict', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    let failConflictOnce = true
    const noteStore = structuredClone(SAMPLE_NOTES)
    let indexData = structuredClone(SAMPLE_INDEX)

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexData)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          const found = noteStore[p]
          if (!found) throw new Error(`not found: ${p}`)
          return structuredClone(found)
        }
        if (actionId === 'save') {
          if (failConflictOnce) {
            failConflictOnce = false
            throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
          }
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            ...noteLineMeta(content),
            sha256: 'sha-idea-2',
          }
          return { path: p, content, sha256: 'sha-idea-2', modifiedAt: 1775999000000, size: content.length }
        }
        if (actionId === 'delete') {
          const p = String(input['path'] ?? '')
          delete noteStore[p]
          indexData = {
            ...indexData,
            notes: indexData.notes.filter((n) => n.path !== p),
          }
          return { path: p, deleted: true }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { stageHost } = mounted

      // Open note from card stream -> pushes URL `path`
      const overviewCardMain = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewCardMain.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true, 'opening note from stream must push history')

      // TabStrip trailing renders ONLY Edit (and Outline when >= 2 headings) in reading mode;
      // standalone Ask AI, Copy full note and paper header controls are removed, unified into TabStrip `...` menu; no <MonoId>
      assert.ok(stageHost.querySelector('.notes-reader-head') === null, 'sticky .notes-reader-head must be removed')
      assert.ok(stageHost.querySelector('.helmx-mono-id') === null, 'document header must omit <MonoId>')
      assert.ok(stageHost.querySelector('.notes-doc-header-controls') === null, 'paper header must omit competing controls')
      assert.ok(stageHost.querySelector('.notes-doc-menu-trigger') === null, 'duplicate paper menu trigger must be removed')
      const tabStripTrailing = stageHost.querySelector('.helmx-tab-strip-trailing')
      assert.ok(tabStripTrailing !== null)
      assert.ok((tabStripTrailing.textContent ?? '').includes('Edit'))
      assert.ok(tabStripTrailing.querySelector('.pane-action-label')?.textContent?.includes('Edit'))
      assert.ok(tabStripTrailing.querySelector('button[aria-label="Copy full note"]') === null, 'Copy full note lives only in the TabStrip `...` menu, not as a standalone trailing button')
      assert.equal((tabStripTrailing.textContent ?? '').includes('Ask AI'), false, 'standalone Ask AI button must be removed from TabStrip trailing')
      assert.equal((tabStripTrailing.textContent ?? '').includes('Delete'), false, 'Delete must not appear permanently in TabStrip trailing')
      assert.ok(stageHost.querySelector('h1.notes-doc-title')?.textContent?.includes('Vault Overview'))

      // Title-source contract: frontmatter `title` is the only title source and is only normalized
      // on write; this fixture has no frontmatter title, so its leading H1 stays in the reading body.
      const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement
      assert.equal(
        (mdBody.textContent ?? '').includes('# Vault Overview'),
        true,
        'H1 without a frontmatter title must be preserved in reading view (no display compensation)',
      )
      assert.ok((mdBody.textContent ?? '').includes('See Linked Guide'))

      // Unified TabStrip `...` menu exposes Note actions (Ask AI, Version History, Copy path, Reload from disk, Delete) + built-in Tab actions
      const copiedValues: string[] = []
      const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copiedValues.push(text)
          },
        },
      })
      try {
        const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
        assert.ok(tabMenuTrigger !== null, 'TabStrip must render unified ... menu trigger')
        await openDropdownMenu(tabMenuTrigger)
        const menuItems = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        assert.ok((menuItems[0] ?? '').includes('Ask AI'), 'Ask AI must be the first item in unified TabStrip menu')
        const menuText = menuItems.join(' | ')
        assert.ok(menuText.includes('Version History'))
        assert.ok(menuText.includes('Copy full note'))
        assert.equal(menuText.includes('Copy raw source'), false, 'plain note without frontmatter omits redundant Copy raw source')
        assert.ok(menuText.includes('Copy path'))
        assert.ok(menuText.includes('Reload from disk'))
        assert.ok(menuText.includes('Delete'))
        assert.ok(menuText.includes('Close'))
        await clickMenuItemByText(document.body, 'Copy full note')
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copiedValues.length, 1)
        assert.ok(copiedValues[0]!.includes('# Vault Overview'))
        assert.ok(harness.logs.notices.some((n) => n.tone === 'info' && n.message.includes('Copied note content')))

        await openDropdownMenu(tabMenuTrigger)
        await clickMenuItemByText(document.body, 'Copy path')
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copiedValues[1], 'topics/overview.md')
        assert.ok(harness.logs.notices.some((n) => n.tone === 'info' && n.message.includes('Copied path')))

        await openDropdownMenu(tabMenuTrigger)
        await clickMenuItemByText(document.body, 'Reload from disk')
        await flushMacrotask()
        await act(async () => {})
      } finally {
        if (origClipboardDesc !== undefined) {
          Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
        } else {
          delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }
      }

      // Double-clicking on reading body must NOT enter edit mode
      await act(async () => {
        mdBody.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.ok(stageHost.querySelector('textarea') === null, 'double-click on reading body must not enter edit mode')

      // Clicking relative `.md` link pushes `topics/linked.md`
      const relLink = [...stageHost.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(relLink !== undefined)
      await act(async () => {
        relLink.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/linked.md')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true, 'relative .md link navigation must push history')

      // Leading list toggle button returns to stream while keeping open note tabs intact
      const listToggleBtn = stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement
      assert.ok(listToggleBtn !== null)
      await act(async () => {
        listToggleBtn.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined)
      assert.equal(
        stageHost.querySelectorAll('.helmx-tab-strip-item').length,
        2,
        'clicking relative .md link kept both overview and linked notes open while returning to list view',
      )

      // Open inbox idea note to check compact modifiedAt + cross-day capturedAt + clickable tag + collapsible raw record
      const ideaCardMain = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLButtonElement
      await act(async () => {
        ideaCardMain.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const visibleIdeaSurface = [...stageHost.querySelectorAll('.notes-reader-surface')].find(
        (el) => (el as HTMLElement).style.display !== 'none',
      ) as HTMLElement
      assert.ok(visibleIdeaSurface !== undefined, 'visible reader surface must exist for idea note')
      const readerMetaText = visibleIdeaSurface.querySelector('.notes-reader-meta')?.textContent ?? ''
      assert.ok(readerMetaText.includes(formatExpectedShortDate(MODIFIED_IDEA_MS)), 'reader shows compact modifiedAt')
      const readerTimeEl = visibleIdeaSurface.querySelector('.notes-reader-time') as HTMLElement | null
      assert.ok((readerTimeEl?.getAttribute('title') ?? '').includes(formatExpectedLocalMinute(MODIFIED_IDEA_MS)))
      assert.equal((stageHost.textContent ?? '').includes('Original spoken ramble verbatim.'), false, 'raw record starts collapsed')

      // Clicking `#arch` tag inside reader jumps back to stream filtered by `arch`
      const readerArchTag = [...stageHost.querySelectorAll('.notes-reader-tag')].find((el) =>
        (el.textContent ?? '').includes('#arch'),
      ) as HTMLButtonElement | undefined
      assert.ok(readerArchTag !== undefined)
      await act(async () => {
        readerArchTag.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined)
      assert.equal(mounted.getParams()['tag'], 'arch')
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)

      // Re-open Quick Architecture Idea to test raw record + CAS save + 409 conflict + Delete via `...` menu
      const filteredIdeaCard = stageHost.querySelector('.notes-card-main') as HTMLButtonElement
      await act(async () => {
        filteredIdeaCard.click()
      })
      await flushMacrotask()
      await act(async () => {})

      await act(async () => {
        buttonByText(stageHost, 'Original record').click()
      })
      assert.ok((stageHost.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Edit in pure WYSIWYG -> Cmd/Ctrl+S -> 409 conflict -> Done retry succeeds with expectedSha256 & returns to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('.helmx-md-toolbar-mode') === null, 'Notes editor hides Source mode toggle')
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null, 'WYSIWYG hydration must not mark draft dirty')
      assert.equal(buttonByText(stageHost, 'Done').disabled, false, 'Done button stays enabled when clean')

      await setWysiwygBody(stageHost, '# Updated Architecture Idea\n\nEdited body.')
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Modified on disk'), '409 conflict shows warning callout')
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Conflict'))

      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 2)
      assert.equal(saveCalls[1]!.input['expectedSha256'], 'sha-idea-1')

      // After Save returns to reading mode, Delete inside unified TabStrip `...` menu triggers ConfirmDialog danger
      const ideaTabMenu = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
      assert.ok(ideaTabMenu !== null)
      await openDropdownMenu(ideaTabMenu)
      await clickMenuItemByText(document.body, 'Delete')
      assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      const confirmButtons = [...stageHost.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete')
      assert.ok(confirmButtons.length >= 1)
      await act(async () => {
        confirmButtons[confirmButtons.length - 1]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'delete').length, 1)
      assert.equal(
        mounted.getParams()['path'],
        'topics/linked.md',
        'deleting active note tab reconciles to remaining open neighbor tab',
      )
    } finally {
      mounted.unmount()
    }
  })

  test('Client Attachments: reading resolveImage + strict assets/ boundary + non-.md download interception + Attachments strip + WYSIWYG toolbar/paste/drop upload + error handling + unmount revoke', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlCounter = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      urlCounter += 1
      const url = `blob:notes-test-${urlCounter}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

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
    const attachmentNote = {
      ...SAMPLE_NOTES[attachmentNotePath]!,
      content: attachmentNoteContent,
      ...noteLineMeta(attachmentNoteContent),
      title: 'Attachment Showcase',
    }

    let failNextUpload = false
    let uploadSeq = 0
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          if (String(input['path'] ?? '') === attachmentNotePath) return structuredClone(attachmentNote)
          return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        }
        return {}
      },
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
          const url = new URL(routePath, 'http://localhost')
          const name = url.searchParams.get('name') ?? `upload-${uploadSeq}.bin`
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
    })

    const mounted = await harness.mount({ path: attachmentNotePath })
    try {
      const { stageHost } = mounted
      await flushMacrotask()
      await act(async () => {})

      // 1. Reading mode resolves relative `assets/...` image via authenticated fetchRoute into blob URL,
      //    while rejecting non-`assets/` relative path (`../other/secret.png`)!
      const resolvedImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement | null
      assert.ok(resolvedImg !== null, 'relative assets/ image must resolve via VaultAssetBlobCache')
      assert.equal(resolvedImg.getAttribute('src'), 'blob:notes-test-1')
      assert.equal(resolvedImg.getAttribute('alt'), 'Architecture')
      const blockedOutsideChip = stageHost.querySelector('[data-unresolved-src="../other/secret.png"]')
      assert.ok(blockedOutsideChip !== null, 'non-assets/ relative image must stay blocked (null)')
      assert.equal(
        harness.logs.fetches.some((f) => f.path.includes('secret.png')),
        false,
        'non-assets/ path must never trigger fetchRoute',
      )

      // 2. Clicking non-.md relative assets/... link triggers authenticated download (`download=1`)
      const pdfLink = [...stageHost.querySelectorAll('a')].find((a) =>
        a.getAttribute('href') === '../../assets/2026-12/spec.pdf',
      )
      assert.ok(pdfLink !== undefined)
      await act(async () => {
        pdfLink.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        harness.logs.fetches.some(
          (f) => f.method === 'GET' && f.path === '/assets?path=assets%2F2026-12%2Fspec.pdf&download=1',
        ),
        'clicking relative assets/ link must fetch with download=1',
      )
      assert.equal(clickedDownloads.length, 1)
      assert.equal(clickedDownloads[0]!.download, 'spec.pdf')

      // 3. Bottom Attachments strip renders referenced assets + size="xs" Download button
      const strip = stageHost.querySelector('.notes-attachments-strip')
      assert.ok(strip !== null, 'reader must render Attachments strip when body references assets/')
      assert.ok((strip.textContent ?? '').includes('arch.png'))
      assert.ok((strip.textContent ?? '').includes('spec.pdf'))
      const stripDownloadBtn = strip.querySelector('button') as HTMLButtonElement | null
      assert.ok(stripDownloadBtn !== null)
      await act(async () => {
        stripDownloadBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(clickedDownloads.length, 2, 'Attachments strip Download button triggers authenticated download')

      // 4. Switch Read -> Edit: cached arch.png blob URL stays warm (NOT revoked prematurely, reused in WYSIWYG!)
      const archFetchesBeforeEdit = harness.logs.fetches.filter(
        (f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png',
      ).length
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await flushMacrotask()
      await act(async () => {})
      assert.equal(
        revokedUrls.includes('blob:notes-test-1'),
        false,
        'Read -> Edit switch must NOT prematurely revoke warm cached blob URL',
      )
      assert.equal(
        harness.logs.fetches.filter((f) => f.path === '/assets?path=assets%2F2026-12%2Farch.png').length,
        archFetchesBeforeEdit,
        'WYSIWYG reuses cached blob URL without redundant fetch',
      )
      const wysiwygImg = stageHost.querySelector('.helmx-md-host img.helmx-md-image') as HTMLImageElement | null
      assert.ok(wysiwygImg !== null && wysiwygImg.getAttribute('src') === 'blob:notes-test-1')

      // 5. Upload trigger #1: Toolbar paperclip <IconButton> -> hidden <input type="file"> -> uploads PNG & inserts relative link!
      const fileInput = stageHost.querySelector('input.helmx-md-file-input') as HTMLInputElement | null
      assert.ok(fileInput !== null, 'editor must render hidden file input')
      const paperclipBtn = stageHost.querySelector('button[aria-label="Upload attachment"]') as HTMLButtonElement | null
      assert.ok(paperclipBtn !== null, 'toolbar must render paperclip Upload attachment button')

      const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'diagram.png', { type: 'image/png' })
      Object.defineProperty(fileInput, 'files', { value: [pngFile], configurable: true })
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        harness.logs.fetches.some(
          (f) => f.method === 'POST' && f.path.includes('name=diagram.png') && f.path.includes('notePath='),
        ),
        'toolbar upload must POST raw file to /assets with name & notePath',
      )

      // 6. Upload trigger #2: Clipboard paste of image file
      const wysiwygRoot = stageHost.querySelector('.notes-wysiwyg-root') as HTMLElement
      const pastedFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'pasted.png', { type: 'image/png' })
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: { files: [pastedFile], items: [] },
      })
      await act(async () => {
        wysiwygRoot.dispatchEvent(pasteEvent)
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=pasted.png')),
        'clipboard image paste must upload via POST /assets',
      )

      // 7. Upload trigger #3: Drag-and-drop non-image file (PDF) -> inserts relative file link `[...](../../assets/...)`
      const droppedFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'manual.pdf', { type: 'application/pdf' })
      const dropEvent = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropEvent, 'dataTransfer', {
        value: { files: [droppedFile], types: ['Files'] },
      })
      await act(async () => {
        wysiwygRoot.dispatchEvent(dropEvent)
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(
        harness.logs.fetches.some((f) => f.method === 'POST' && f.path.includes('name=manual.pdf')),
        'drag-and-drop must upload via POST /assets',
      )

      // Inspect live WYSIWYG Markdown: all 3 uploaded relative links present, ZERO `blob:` URLs!
      const liveMd = getWysiwygBody(stageHost)
      assert.ok(liveMd.includes('![diagram.png](../../assets/2026-12/20261203-120001-diagram.png)'))
      assert.ok(liveMd.includes('![pasted.png](../../assets/2026-12/20261203-120002-pasted.png)'))
      assert.ok(liveMd.includes('[manual.pdf](../../assets/2026-12/20261203-120003-manual.pdf)'))
      assert.equal(liveMd.includes('blob:'), false, 'Markdown source must NEVER contain blob: URLs')

      // 8. Upload failure notifies error via ctx.notify WITHOUT inserting any broken link
      const valueBeforeError = liveMd
      failNextUpload = true
      const tooBigFile = new File([new Uint8Array([1, 2, 3])], 'too-big.png', { type: 'image/png' })
      const badDrop = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(badDrop, 'dataTransfer', {
        value: { files: [tooBigFile], types: ['Files'] },
      })
      await act(async () => {
        wysiwygRoot.dispatchEvent(badDrop)
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(getWysiwygBody(stageHost), valueBeforeError, 'failed upload must NOT insert broken link')
      assert.ok(
        harness.logs.notices.some((n) => n.tone === 'error' && n.message.includes('20 MiB')),
        'failed upload must notify user via ctx.notify',
      )
    } finally {
      mounted.unmount()
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
      window.HTMLAnchorElement.prototype.click = origAnchorClick
    }

    // 9. Screen unmount disposes VaultAssetBlobCache and revokes cached blob URLs
    assert.ok(revokedUrls.includes('blob:notes-test-1'), 'unmounting NotesLibraryScreen must revoke cached blob URLs')
  })

  test('Auto-search return & cross-folder search rescue', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'zh-CN',
      hostedSidebar: true,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({ folder: 'topics', path: 'topics/overview.md' })
    try {
      const { stageHost, sidebarSlot } = mounted
      assert.ok(sidebarSlot !== null)
      const searchInput = sidebarSlot.querySelector('input[type="text"]') as HTMLInputElement | null
      assert.ok(searchInput !== null)

      // While editing, typing search MUST NOT switch away from active editor tab
      await act(async () => {
        buttonByText(stageHost, '编辑').click()
      })
      await act(async () => {
        setInputValue(searchInput, 'Architecture')
      })
      assert.equal(mounted.getParams()['path'], 'topics/overview.md', 'search input must not leave active editor tab')

      // Exit edit, clear query, then type search while reading -> auto-activates list tab (`path: undefined`)
      await act(async () => {
        buttonByText(stageHost, '完成').click()
      })
      await flushMacrotask()
      await act(async () => {})
      await act(async () => {
        setInputValue(searchInput, '')
      })
      await act(async () => {
        setInputValue(searchInput, 'Architecture')
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined, 'typing search while reading must return to card stream')

      // Currently scoped to `topics` (0 matches for Architecture), while All Notes has 1 match!
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 0)
      const rescueBtn = buttonByText(stageHost, '在全部笔记中查看 1 条匹配')
      await act(async () => {
        rescueBtn.click()
      })
      await act(async () => {})

      // Rescue clears `folder` while preserving `query` -> shows the matching card immediately!
      assert.equal(mounted.getParams()['folder'], undefined)
      assert.equal(searchInput.value, 'Architecture')
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)
      assert.ok((stageHost.querySelector('.notes-card-title')?.textContent ?? '').includes('Quick Architecture Idea'))
    } finally {
      mounted.unmount()
    }
  })

  test('Live meta.rev auto-refresh & split CTA routing: refreshes clean kept-alive notes while preserving open editor & original sha256', async () => {
    const notesConv = makeNotesConv(7, 'notes')
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [notesConv] })

    let serverOverviewBody = '# Vault Overview\n\nInitial server body.'
    const harness = createHarness({
      locale: 'en',
      isSplit: true,
      hostedSidebar: false,
      autoSaveDelayMs: 60_000,
      conversations: [notesConv],
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          if (p === 'topics/overview.md') {
            return {
              ...SAMPLE_NOTES['topics/overview.md']!,
              content: serverOverviewBody,
              ...noteLineMeta(serverOverviewBody),
            }
          }
          return structuredClone(SAMPLE_NOTES[p])
        }
        if (actionId === 'save') {
          const content = String(input['content'] ?? '')
          return {
            path: String(input['path'] ?? ''),
            content,
            sha256: 'sha-overview-2',
            modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
            size: content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted

      // Split CTA routes to existing top-level human notes conversation via openScreen
      await act(async () => {
        buttonByText(stageHost, 'Assistant').click()
      })
      assert.deepEqual(harness.logs.screens, ['conversation:profile:notes'])
      assert.equal(harness.logs.splitScreens.length, 0)

      // Live meta.rev increment while reading silently refreshes index & open clean note
      const indexCountBefore = harness.logs.actions.filter((a) => a.actionId === 'index').length
      serverOverviewBody = '# Vault Overview\n\nUpdated silently after assistant turn.'
      setBuiltinClientStub({ docs: { meta: { rev: 2 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'index').length, indexCountBefore + 1)
      assert.ok((stageHost.textContent ?? '').includes('Updated silently after assistant turn.'))

      // Entering Edit mode (clean or dirty) MUST skip meta.rev & manual Refresh note refetches
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const readCountBeforeCleanEditRev = harness.logs.actions.filter((a) => a.actionId === 'read').length
      serverOverviewBody = '# Vault Overview\n\nDisk changed while clean editor is open.'
      setBuiltinClientStub({ docs: { meta: { rev: 3 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read').length, readCountBeforeCleanEditRev)

      const refreshBtn = stageHost.querySelector('button[aria-label="Refresh"]') as HTMLButtonElement | null
      assert.ok(refreshBtn !== null)
      await act(async () => {
        refreshBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'read').length, readCountBeforeCleanEditRev)
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null)
      assert.equal(buttonByText(stageHost, 'Done').disabled, false)

      // Dirty draft preserved across meta.rev increment & saves with original sha256
      await setWysiwygBody(stageHost, 'My unsaved local draft text')
      setBuiltinClientStub({ docs: { meta: { rev: 4 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(getWysiwygBody(stageHost), 'My unsaved local draft text')

      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCall = harness.logs.actions.find((a) => a.actionId === 'save')
      assert.ok(saveCall !== undefined)
      assert.equal(saveCall.input['expectedSha256'], 'sha-overview-1')
    } finally {
      mounted.unmount()
    }
  })

  test('Open Notes Assistant CTA: ignores derived @notes subagent and helmx-owned sessions', async () => {
    const derivedSubagentConv: ConversationSummary = {
      ...makeNotesConv(11, 'notes'),
      parentConversationId: 1,
      ownedBy: 'helmx',
    }
    const automatedTopLevelConv: ConversationSummary = {
      ...makeNotesConv(12, 'notes'),
      ownedBy: 'helmx',
    }
    const nonHumanNotesConvs = [derivedSubagentConv, automatedTopLevelConv]
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: nonHumanNotesConvs })

    const harness = createHarness({
      locale: 'en',
      isSplit: false,
      hostedSidebar: true,
      conversations: nonHumanNotesConvs,
      onAction: (actionId) => (actionId === 'index' ? structuredClone(SAMPLE_INDEX) : {}),
    })

    const mounted = await harness.mount({})
    try {
      await act(async () => {
        buttonByText(mounted.stageHost, 'Assistant').click()
      })
      assert.deepEqual(harness.logs.splitScreens, ['agent:notes'])
    } finally {
      mounted.unmount()
    }
  })

  test('NoteBodySurface collapses custom extraFields behind Properties toggle and expands KvGrid on click', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const extraContent = '---\ntitle: Clipping With Source\nsource: https://example.com\n---\n\nBody text.'
    const extraNote = {
      path: 'topics/clipping.md',
      title: 'Clipping With Source',
      content: extraContent,
      ...noteLineMeta(extraContent),
      tags: ['arch'],
      extraFields: [
        { key: 'source', value: 'https://example.com' },
        { key: 'reviewers', items: ['alice', 'bob'] },
      ],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 128,
      sha256: 'sha-extra-1',
    }
    const indexWithClipping = {
      ...structuredClone(SAMPLE_INDEX),
      notes: [
        ...structuredClone(SAMPLE_INDEX.notes),
        {
          path: 'topics/clipping.md',
          title: 'Clipping With Source',
          excerpt: 'Body text.',
          tags: ['arch'],
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: 128,
          folder: 'topics',
        },
      ],
    }
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      conversations: [],
      onAction: (actionId) => {
        if (actionId === 'index') return indexWithClipping
        if (actionId === 'read') return extraNote
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/clipping.md' })
    try {
      assert.ok(mounted.stageHost.querySelector('.notes-extra-meta-card') === null)
      const toggle = mounted.stageHost.querySelector('.notes-extra-meta-toggle') as HTMLButtonElement | null
      assert.ok(toggle !== null, 'extraFields must render collapsible Properties toggle')
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.ok((toggle.textContent ?? '').includes('Properties (2)'))
      assert.ok(mounted.stageHost.querySelector('.notes-extra-meta-panel') === null, 'Properties panel starts collapsed')

      await act(async () => {
        toggle.click()
      })
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      const panel = mounted.stageHost.querySelector('.notes-extra-meta-panel')
      assert.ok(panel !== null, 'clicking Properties expands .notes-extra-meta-panel')
      assert.ok(panel.querySelector('.kv-grid') !== null)
      assert.ok(panel.textContent?.includes('source'))
      assert.ok(panel.textContent?.includes('https://example.com'))
      const badges = Array.from(panel.querySelectorAll('.badge')).map((el) => el.textContent)
      assert.deepEqual(badges, ['alice', 'bob'])
    } finally {
      mounted.unmount()
    }
  })

  test('Card clicks & mobile sidebar taps open pinned tabs; standalone remount builds pure in-memory tabs from initialPath', async () => {
    setBuiltinClientStub({
      docs: {
        meta: { rev: 1 },
        sources: {
          vaults: [
            { id: 'work', label: 'Work Docs', nodeId: 'local', path: '/mock/work' },
          ],
        },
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
    const workContent = '---\ntitle: "Work Spec"\n---\n\nWork spec body.'
    const workNote = {
      path: 'spec.md',
      title: 'Work Spec',
      content: workContent,
      ...noteLineMeta(workContent),
      tags: ['work'],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 80,
      sha256: 'sha-work-spec',
    }
    const handleAction = (actionId: string, input: Record<string, unknown>) => {
      const vault = input['vault']
      if (actionId === 'vaults') {
        return {
          vaults: [
            { id: 'default', label: 'Default Vault', nodeId: 'local', path: '/mock/notes', isDefault: true, exists: true, online: true },
            { id: 'work', label: 'Work Docs', nodeId: 'local', path: '/mock/work', isDefault: false, exists: true, online: true },
          ],
        }
      }
      if (actionId === 'index') return vault === 'work' ? structuredClone(workIndex) : structuredClone(SAMPLE_INDEX)
      if (actionId === 'read') {
        if (vault === 'work') return structuredClone(workNote)
        return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
      }
      return {}
    }

    // 1. Card clicks open pinned tabs directly so navigating list -> card B preserves card A
    const h1 = createHarness({ locale: 'en', hostedSidebar: true, onAction: handleAction })
    const m1 = await h1.mount({})
    try {
      const cardA = [...m1.stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        cardA.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(m1.stageHost.querySelectorAll('.helmx-tab-strip-item').length, 1)
      assert.equal(
        m1.stageHost.querySelector('.helmx-tab-strip-item')!.classList.contains('is-preview'),
        false,
        'card click opens pinned tab directly',
      )

      // Return to list via leading 28px list button, open card B -> both A and B remain open
      await act(async () => {
        ;(m1.stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement).click()
      })
      await act(async () => {})
      assert.equal(m1.getParams()['path'], undefined)
      const cardB = [...m1.stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLButtonElement
      await act(async () => {
        cardB.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const labels = [...m1.stageHost.querySelectorAll('.helmx-tab-strip-item')].map((el) => el.textContent ?? '')
      assert.equal(labels.length, 2, 'opening second card preserves first card tab')
      assert.ok(labels.some((t) => t.includes('Vault Overview')))
      assert.ok(labels.some((t) => t.includes('Quick Architecture Idea')))

      // Also open Linked Guide from desktop sidebar -> 3rd tab opens pinned directly
      const linkedSidebarBtn = [...m1.sidebarSlot!.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement
      await act(async () => {
        linkedSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const items = [...m1.stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(items.length, 3)
      assert.equal(items[2]!.classList.contains('is-preview'), false)
    } finally {
      m1.unmount()
    }

    // 2. Unmount -> remount with bare params `{}` starts cleanly on list view (no standalone tab persistence)
    const h2 = createHarness({ locale: 'en', hostedSidebar: true, onAction: handleAction })
    const m2 = await h2.mount({})
    try {
      await flushMacrotask()
      await act(async () => {})
      assert.equal(m2.stageHost.querySelectorAll('.helmx-tab-strip-item').length, 0)
      assert.equal(m2.getParams()['path'], undefined)
    } finally {
      m2.unmount()
    }

    // 3. Remount with explicit initialPath opens that note tab directly in-memory
    const h3 = createHarness({ locale: 'en', hostedSidebar: true, onAction: handleAction })
    const m3 = await h3.mount({ vault: 'work', path: 'spec.md' })
    try {
      await flushMacrotask()
      await act(async () => {})
      const workItems = [...m3.stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(workItems.length, 1)
      assert.ok((workItems[0]!.textContent ?? '').includes('Work Spec'))
      assert.equal(workItems[0]!.classList.contains('is-preview'), false)
    } finally {
      m3.unmount()
    }

    // 4. Mobile (`<= 860px`) sidebar tap opens pinned tab directly (no unreachable double-tap)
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
      const hMobile = createHarness({ locale: 'en', hostedSidebar: true, onAction: handleAction })
      const mMobile = await hMobile.mount({})
      try {
        const topicsToggle = [...mMobile.sidebarSlot!.querySelectorAll('.notes-tree-chevron')].find((el) =>
          (el.getAttribute('aria-label') ?? '').includes('topics'),
        ) as HTMLButtonElement
        await act(async () => {
          topicsToggle.click()
        })
        const overviewFile = [...mMobile.sidebarSlot!.querySelectorAll('.notes-tree-file')].find((el) =>
          (el.textContent ?? '').includes('Vault Overview'),
        ) as HTMLButtonElement
        const linkedFile = [...mMobile.sidebarSlot!.querySelectorAll('.notes-tree-file')].find((el) =>
          (el.textContent ?? '').includes('Linked Guide'),
        ) as HTMLButtonElement
        await act(async () => {
          overviewFile.click()
        })
        await flushMacrotask()
        await act(async () => {
          linkedFile.click()
        })
        await flushMacrotask()
        await act(async () => {})
        const mobileTabs = [...mMobile.stageHost.querySelectorAll('.helmx-tab-strip-item')]
        assert.equal(mobileTabs.length, 2, 'mobile sidebar taps must NOT replace previous note tab')
        assert.equal(mobileTabs[0]!.classList.contains('is-preview'), false)
        assert.equal(mobileTabs[1]!.classList.contains('is-preview'), false)
      } finally {
        mMobile.unmount()
      }
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  test('SSR renderToString: renders safely without browser DOM globals', () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({
      locale: 'zh-CN',
      onAction: () => SAMPLE_INDEX,
    })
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
    assert.ok(html.includes('笔记库'))
    assert.ok(html.includes('笔记助手'))
    assert.ok(html.includes('正在加载笔记库...'))
    assert.equal(EMOJI_RE.test(html), false)
  })

  test('Sidebar folder CRUD (create/rename/delete with 409 folder_not_empty non-.md guard) & file rename/move dialogs', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const indexStore = structuredClone(SAMPLE_INDEX)
    const noteStore = structuredClone(SAMPLE_NOTES)
    indexStore.tree.push({
      name: 'reading',
      path: 'reading',
      kind: 'dir',
      count: 0,
      children: [],
    })

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexStore)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'create_folder') {
          const p = String(input['path'] ?? '')
          indexStore.tree.push({ name: p, path: p, kind: 'dir', count: 0, children: [] })
          return { path: p, created: true }
        }
        if (actionId === 'rename_folder') {
          const oldPath = String(input['path'] ?? '')
          const newPath = String(input['newPath'] ?? '')
          for (const node of indexStore.tree) {
            if (node.kind === 'dir' && node.path === oldPath) {
              node.name = newPath
              node.path = newPath
              for (const child of node.children ?? []) {
                child.path = `${newPath}${child.path.slice(oldPath.length)}`
              }
            }
          }
          const movedNotes: Array<{ oldPath: string; path: string }> = []
          for (const n of indexStore.notes) {
            if (n.path.startsWith(`${oldPath}/`)) {
              const prevPath = n.path
              n.path = `${newPath}${prevPath.slice(oldPath.length)}`
              n.folder = newPath
              movedNotes.push({ oldPath: prevPath, path: n.path })
              const doc = noteStore[prevPath]
              if (doc) {
                delete noteStore[prevPath]
                noteStore[n.path] = { ...doc, path: n.path }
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
          indexStore.tree = indexStore.tree.filter((n) => n.path !== p)
          return { path: p, deleted: true, deletedNotes: [], deletedOtherFiles: recursive ? 2 : 0, deletedAssets: [], retainedAssets: [] }
        }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const newPath = typeof input['newPath'] === 'string' ? input['newPath'] : `guides/${String(input['title'] ?? '')}.md`
          const title = (newPath.split('/').at(-1) ?? newPath).replace(/\.md$/i, '')
          const prev = noteStore[oldPath]!
          delete noteStore[oldPath]
          noteStore[newPath] = { ...prev, path: newPath, title }
          return {
            oldPath,
            path: newPath,
            title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_OVERVIEW_MS + 1000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost, sidebarSlot } = mounted
      assert.ok(sidebarSlot !== null)

      // 1) Sidebar `+` New folder button validates reserved `assets` inline, then creates `archive`
      const newFolderBtn = sidebarSlot.querySelector('button[aria-label="New folder"]') as HTMLButtonElement | null
      assert.ok(newFolderBtn !== null)
      await act(async () => {
        newFolderBtn.click()
      })
      const folderInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement | null
      assert.ok(folderInput !== null)
      await act(async () => {
        setInputValue(folderInput, 'assets')
      })
      await act(async () => {
        buttonByText(stageHost, 'Create').click()
      })
      assert.ok((stageHost.textContent ?? '').includes('reserved'))
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create_folder').length, 0)

      await act(async () => {
        setInputValue(folderInput, 'archive')
      })
      await act(async () => {
        buttonByText(stageHost, 'Create').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(
        harness.logs.actions.find((a) => a.actionId === 'create_folder')?.input,
        { path: 'archive' },
      )

      // 2) Directory `...` menu -> Rename/Move `topics` to `guides` migrates active tab in-place
      const topicsMenuBtn = sidebarSlot.querySelector('button[aria-label="Folder actions for topics"]') as HTMLButtonElement | null
      assert.ok(topicsMenuBtn !== null)
      await openDropdownMenu(topicsMenuBtn)
      await clickMenuItemByText(stageHost, 'Rename / Move')
      const renameFolderInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement | null
      assert.ok(renameFolderInput !== null && renameFolderInput.value === 'topics')
      await act(async () => {
        setInputValue(renameFolderInput, 'guides')
      })
      await act(async () => {
        buttonByText(stageHost, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(
        harness.logs.actions.find((a) => a.actionId === 'rename_folder')?.input,
        { path: 'topics', newPath: 'guides' },
      )
      assert.equal(mounted.getParams()['path'], 'guides/overview.md')

      // 3) Delete empty-in-tree folder `reading` -> server 409 folder_not_empty opens ConfirmDialog with exact 2 non-note files!
      const readingMenuBtn = sidebarSlot.querySelector('button[aria-label="Folder actions for reading"]') as HTMLButtonElement | null
      assert.ok(readingMenuBtn !== null)
      await openDropdownMenu(readingMenuBtn)
      await clickMenuItemByText(stageHost, 'Delete folder')
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('2 non-note file(s)'))
      await act(async () => {
        buttonByText(stageHost, 'Delete').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const deleteFolderCalls = harness.logs.actions.filter((a) => a.actionId === 'delete_folder')
      assert.equal(deleteFolderCalls.length, 2)
      assert.deepEqual(deleteFolderCalls[0]!.input, { path: 'reading' })
      assert.deepEqual(deleteFolderCalls[1]!.input, { path: 'reading', recursive: true })
    } finally {
      mounted.unmount()
    }
  })

  test('NoteStreamView cards render multi-line preview and expose right-side `...` dropdown (rename, move, delete)', async () => {
    const indexStore = structuredClone(SAMPLE_INDEX)
    const noteStore: Record<string, (typeof SAMPLE_NOTES)[string]> = structuredClone(SAMPLE_NOTES)
    indexStore.notes = indexStore.notes.map((n) =>
      n.path === 'inbox/2026-04/20260412-1030-idea.md'
        ? { ...n, preview: 'Line one summary\n\n• Bullet item A\n• Bullet item B' }
        : n,
    )
    const harness = createHarness({
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(indexStore)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'list_assets') return { assets: [], complete: true }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const titleInput = typeof input['title'] === 'string' ? input['title'].trim() : ''
          const newPathInput = typeof input['newPath'] === 'string' ? input['newPath'].trim() : ''
          const targetPath =
            newPathInput !== ''
              ? newPathInput
              : `${oldPath.includes('/') ? `${oldPath.slice(0, oldPath.lastIndexOf('/'))}/` : ''}${titleInput}.md`
          const nextTitle = titleInput !== '' ? titleInput : (targetPath.split('/').at(-1) ?? targetPath).replace(/\.md$/i, '')
          const nextFolder = targetPath.includes('/') ? targetPath.slice(0, targetPath.lastIndexOf('/')) : ''
          const prevDoc = noteStore[oldPath]
          if (prevDoc !== undefined) {
            delete noteStore[oldPath]
            noteStore[targetPath] = { ...prevDoc, path: targetPath, title: nextTitle }
          }
          indexStore.notes = indexStore.notes.map((n) =>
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
        }
        if (actionId === 'delete') {
          const p = String(input['path'] ?? '')
          delete noteStore[p]
          indexStore.notes = indexStore.notes.filter((n) => n.path !== p)
          return { path: p, deleted: true, deletedAssets: [], retainedAssets: [] }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { stageHost } = mounted

      // 1) Card prefers multi-line `preview` over single-line `excerpt`, and falls back to `excerpt` when absent
      const ideaCard = [...stageHost.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLElement | undefined
      assert.ok(ideaCard !== undefined)
      const ideaPreview = ideaCard.querySelector('.notes-card-excerpt')
      assert.ok(ideaPreview !== null)
      assert.equal(ideaPreview.textContent, 'Line one summary\n\n• Bullet item A\n• Bullet item B')

      const overviewCard = [...stageHost.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLElement | undefined
      assert.ok(overviewCard !== undefined)
      const overviewPreview = overviewCard.querySelector('.notes-card-excerpt')
      assert.ok(overviewPreview !== null && (overviewPreview.textContent ?? '').includes('Read the linked guide'))

      // 2) Right-side `...` button is a sibling of `.notes-card-main` (not nested), uses single-stop roving (`tabindex="-1"`),
      //    and is keyboard-reachable via ArrowRight from the card's primary trigger (returning via ArrowLeft)
      const ideaMainBtn = ideaCard.querySelector('.notes-card-main') as HTMLButtonElement | null
      const ideaMoreBtn = ideaCard.querySelector('.notes-card-more-btn') as HTMLButtonElement | null
      assert.ok(ideaMainBtn !== null && ideaMoreBtn !== null)
      assert.equal(ideaMainBtn.contains(ideaMoreBtn), false, '`...` trigger must not be nested inside card main button')
      assert.equal(ideaMoreBtn.getAttribute('tabindex'), '-1', '`...` trigger participates in single-stop roving via ArrowRight')
      ideaMainBtn.focus()
      await act(async () => {
        ideaMainBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      })
      assert.ok(document.activeElement === ideaMoreBtn, 'ArrowRight from card main button must focus `...` trigger')
      await act(async () => {
        ideaMoreBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
      })
      assert.ok(document.activeElement === ideaMainBtn, 'ArrowLeft from `...` trigger must return focus to card main button')

      // 3) Opening `...` menu must NOT open the note detail view, and Rename works end-to-end
      await openDropdownMenu(ideaMoreBtn)
      assert.equal(mounted.getParams()['path'], undefined, 'opening card `...` menu must not navigate into note')
      await clickMenuItemByText(stageHost, 'Rename')
      const renameInput = stageHost.querySelector('.helmx-modal input') as HTMLInputElement | null
      assert.ok(renameInput !== null && renameInput.value === 'Quick Architecture Idea')
      await act(async () => {
        setInputValue(renameInput, 'Refined Idea')
      })
      await act(async () => {
        buttonByText(stageHost, 'Save').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, {
        path: 'inbox/2026-04/20260412-1030-idea.md',
        title: 'Refined Idea',
      })

      // 4) Move to... from card `...` menu opens move modal and calls rename(newPath)
      const movedCard = [...stageHost.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Refined Idea'),
      ) as HTMLElement | undefined
      assert.ok(movedCard !== undefined)
      const movedMoreBtn = movedCard.querySelector('.notes-card-more-btn') as HTMLButtonElement
      await openDropdownMenu(movedMoreBtn)
      await clickMenuItemByText(stageHost, 'Move to...')
      const topicsOption = [...stageHost.querySelectorAll('.notes-move-folder-option')].find((el) =>
        (el.textContent ?? '').includes('topics'),
      ) as HTMLButtonElement | undefined
      assert.ok(topicsOption !== undefined)
      await act(async () => {
        topicsOption.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Move').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const renameCalls = harness.logs.actions.filter((a) => a.actionId === 'rename')
      assert.equal(renameCalls.length, 2)
      assert.deepEqual(renameCalls[1]!.input, {
        path: 'inbox/2026-04/Refined Idea.md',
        newPath: 'topics/Refined Idea.md',
      })

      // 5) Delete from card `...` menu opens ConfirmDialog and deletes note on confirm
      const deleteCard = [...stageHost.querySelectorAll('.notes-card')].find((el) =>
        (el.textContent ?? '').includes('Refined Idea'),
      ) as HTMLElement | undefined
      assert.ok(deleteCard !== undefined)
      const deleteMoreBtn = deleteCard.querySelector('.notes-card-more-btn') as HTMLButtonElement
      await openDropdownMenu(deleteMoreBtn)
      await clickMenuItemByText(stageHost, 'Delete')
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      await act(async () => {
        buttonByText(stageHost, 'Delete').click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'delete')?.input, {
        path: 'topics/Refined Idea.md',
      })
    } finally {
      mounted.unmount()
    }
  })

  test('NoteStreamView header SearchBox syncs with sidebar, supplements deep-body FTS5 hits with snippets without reordering, and powers cross-folder rescue', async () => {
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'search') {
          const q = String(input['query'] ?? '').toLowerCase()
          if (q === 'deepsecretphrase') {
            return {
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
          }
          return { hits: [], hasMore: false }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ folder: 'inbox/2026-04' })
    try {
      const { stageHost, sidebarSlot } = mounted
      const streamSearch = stageHost.querySelector('.notes-stream-search input[type="text"]') as HTMLInputElement | null
      const sidebarSearch = sidebarSlot?.querySelector('.notes-sidebar-search input[type="text"]') as HTMLInputElement | null
      assert.ok(streamSearch !== null, 'NoteStreamView header must expose a SearchBox')
      assert.ok(sidebarSearch !== null, 'NotesSidebar must keep its synced SearchBox')

      // 1) Typing a deep-body query inside inbox/2026-04 syncs to sidebar and surfaces cross-folder FTS5 rescue CTA
      await act(async () => {
        setInputValue(streamSearch, 'deepsecretphrase')
      })
      assert.equal(sidebarSearch.value, 'deepsecretphrase', 'stream SearchBox and sidebar SearchBox must share query state')

      await waitForCondition(
        () => (stageHost.textContent ?? '').includes('View 1 match in All Notes'),
        2000,
      )
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 0)

      // 2) Clicking rescue CTA clears folder and displays the deep-body matched card with its FTS5 snippet
      const rescueBtn = buttonByText(stageHost, 'View 1 match in All Notes')
      await act(async () => {
        rescueBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['folder'], undefined)
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 1)
      const matchedCard = stageHost.querySelector('.notes-card') as HTMLElement
      assert.ok((matchedCard.querySelector('.notes-card-title')?.textContent ?? '').includes('Linked Guide'))
      assert.equal(
        matchedCard.querySelector('.notes-card-excerpt')?.textContent,
        '...paragraph 30 mentions deepsecretphrase in full detail...',
      )
    } finally {
      mounted.unmount()
    }
  })

})
