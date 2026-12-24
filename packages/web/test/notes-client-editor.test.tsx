/**
 * `builtin:notes` client DOM tests — WYSIWYG integration, Milkdown image NodeView, BlobCache StrictMode, shortcuts, and auto-save.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { act } from 'react'
import { preloadMarkdownEditorRuntime, type MarkdownEditorActiveState, type MarkdownEditorLoader } from '@helmx/ui'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  EMOJI_RE, MODIFIED_IDEA_MS, MODIFIED_OVERVIEW_MS, actClick, actKey, actType, buttonByText,
  clickAndSettle, clickMenuItemByText, clickTabMenuItem, createDeferred, createDomWysiwygLoader,
  createNotesMemoryActions, dispatchNotesCommand, enterEdit, findCardMain, findTabItem,
  findTabTrigger, flushAct, flushMacrotask, getWysiwygBody, makeNoteFixture, makePngResponse,
  makeRect, makeStandbyCall, makeVault, noteLineMeta, openDropdownMenu, queryTabMenuBtn, setWysiwygBody,
  actViaSelectionBar, settle, setupNotesTestSuite, toggleBoldViaSelectionBar, waitForCondition, waitForProseMirror, withBlobUrlMock,
  withMockClipboard, withNotesHost, withNotesMounted,
  type FocusCallRecord, type NotesHarness, type NotesHarnessOptions, type NotesMounted,
} from './helpers/notes-client-harness.js'

const mockRect = (el: HTMLElement, top: number, height: number, left = 24, width = 640): void => {
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => makeRect(width, height, { top, left }) })
}
const queryTitleInput = (scope: ParentNode): HTMLTextAreaElement => scope.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
const mountNote = <T,>(
  path: string,
  opts: Partial<NotesHarnessOptions & { metaRev?: number }> & { onAction: NotesHarnessOptions['onAction'] },
  fn: (ctx: NotesMounted & { harness: NotesHarness }) => T | Promise<T>,
) => withNotesMounted({ locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, ...opts }, { path }, fn)

describe('notes-client-editor', () => {
  setupNotesTestSuite()

  test('WYSIWYG editor integration: pure WYSIWYG (no Source toggle), filename title rename, inline editable ### 原始记录, and Mod+S single-fire save', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-idea-saved' })
    mem.noteStore['inbox/2026-04/20260412-1030-idea.md'] = { ...mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!, content: 'Separate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.' }

    await mountNote('inbox/2026-04/20260412-1030-idea.md', { onAction: mem.onAction }, async ({ stageHost, getParams, harness }) => {
      const pm = await enterEdit(stageHost)
      assert.equal(EMOJI_RE.test(stageHost.textContent ?? ''), false)
      for (const sel of ['.helmx-md-toolbar-mode', '.notes-autosave-status', 'h1.notes-doc-title', '.notes-wysiwyg-footer', '.notes-raw-record-toggle', '.notes-wysiwyg-raw-toggle']) assert.ok(stageHost.querySelector(sel) === null)
      assert.equal(buttonByText(stageHost, 'Done').disabled, false)
      for (const label of ['Heading 1', 'Heading 2', 'Heading 3', 'Blockquote', 'Code block', 'Insert table', 'Horizontal rule']) assert.ok(stageHost.querySelector(`button[aria-label="${label}"]`) !== null)
      assert.ok((pm.textContent ?? '').includes('Original spoken ramble verbatim.'))

      await toggleBoldViaSelectionBar(stageHost)
      await actClick(stageHost.querySelector('button[aria-label="Heading 2"]'))
      assert.equal(stageHost.querySelector('button[aria-label="Heading 2"]')?.getAttribute('aria-pressed'), 'true')

      await actType(queryTitleInput(stageHost), 'Refined Architecture Idea')
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)
      await actKey(pm, 's', { ctrlKey: true }); await settle()

      const saves = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saves.length, 1)
      const saved = String(saves[0]!.input['content'] ?? '')
      assert.ok(!saved.startsWith('---') && saved.includes('**Separate mechanism from policy cleanly.') && saved.includes('Original spoken ramble verbatim.**'))
      assert.deepEqual(harness.logs.actions.filter((a) => a.actionId === 'rename').map((a) => a.input), [{ path: 'inbox/2026-04/20260412-1030-idea.md', title: 'Refined Architecture Idea' }])
      assert.ok(getParams()['path'] === 'inbox/2026-04/Refined Architecture Idea.md' && (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved') && stageHost.querySelector('h1.notes-doc-title') === null)
    })
  })

  test('Title rename validation & conflict: illegal filename chars show inline alert without RPC, duplicate 409 shows conflict error and preserves draft', async () => {
    const mem = createNotesMemoryActions({ onRename: () => { throw Object.assign(new Error('already_exists'), { code: 'already_exists', status: 409 }) } })
    await mountNote('topics/overview.md', { onAction: mem.onAction }, async ({ stageHost, harness }) => {
      await enterEdit(stageHost)
      const titleInput = queryTitleInput(stageHost)
      await actType(titleInput, 'Bad/Title')
      assert.ok(titleInput.getAttribute('aria-invalid') === 'true' && (stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('Title cannot contain'))
      await act(async () => titleInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }))); await flushMacrotask()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)

      await actType(titleInput, 'linked'); await actKey(titleInput, 'Enter'); await settle()
      assert.ok(harness.logs.actions.filter((a) => a.actionId === 'rename').length === 1 && (stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists') && stageHost.querySelector('h1.notes-doc-title') === null)
    })
  })

  test('Pure standard Markdown plain notes: body-only edits stay 100% YAML-free and editing the reading title renames file via notes.rename', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-saved-no-fm' })
    mem.noteStore['topics/plain.md'] = makeNoteFixture('topics/plain.md', 'plain', 'Just a raw plain note without frontmatter or H1.', { sha256: 'sha-plain-1' })

    await mountNote('topics/plain.md', { onAction: mem.onAction }, async ({ stageHost, getParams, harness }) => {
      await enterEdit(stageHost); assert.equal(queryTitleInput(stageHost).value, 'plain')
      await toggleBoldViaSelectionBar(stageHost); await clickAndSettle(buttonByText(stageHost, 'Done'))
      assert.equal(String(harness.logs.actions.find((a) => a.actionId === 'save')!.input['content'] ?? '').startsWith('---'), false)

      await act(async () => stageHost.querySelector('h1.notes-doc-title')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))); await flushAct(2)
      assert.ok(queryTitleInput(stageHost) === null && stageHost.querySelector('h1.notes-doc-title') !== null)

      await enterEdit(stageHost)
      const editable = queryTitleInput(stageHost); assert.equal(editable.value, 'plain')
      await actType(editable, 'Renamed Plain Note'); await clickAndSettle(buttonByText(stageHost, 'Done'))
      assert.deepEqual(harness.logs.actions.filter((a) => a.actionId === 'rename').map((a) => a.input), [{ path: 'topics/plain.md', title: 'Renamed Plain Note' }])
      assert.ok(getParams()['path'] === 'topics/Renamed Plain Note.md' && !mem.noteStore['topics/Renamed Plain Note.md']!.content.startsWith('---'))
    })
  })

  test('WYSIWYG Mod+Click link navigation: plain click edits text without navigating, Mod+Click opens linked tab while keeping dirty draft alive in background tab', async () => {
    const mem = createNotesMemoryActions({ beforeSave: () => { throw new Error('offline') } })
    await withNotesHost({ onAction: mem.onAction }, { path: 'topics/overview.md' }, async ({ host, pane, getParams, harness }) => {
      const stageHost = pane()
      const pm = await enterEdit(stageHost)
      const findLink = () => [...pm.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')!
      await actClick(findLink(), {}); assert.equal(getParams()['path'], 'topics/overview.md')

      await setWysiwygBody(stageHost, '# Vault Overview\n\nModified draft with [Linked Guide](./linked.md).')
      await actClick(findLink(), { ctrlKey: true }); await settle()
      assert.equal(getParams()['path'], 'topics/linked.md')
      assert.equal(harness.logs.openScreens.at(-1)?.options?.history, 'push')
      await actClick(findTabTrigger(host, 'Vault Overview')); await flushAct(1)
      assert.ok(findTabItem(host, 'Vault Overview').classList.contains('is-dirty') && stageHost.querySelector('.notes-autosave-status') !== null)
    })
  })

  test('WYSIWYG graceful fallback: loader failure displays warning Callout and falls back to working Source Textarea', async () => {
    const failingLoader: MarkdownEditorLoader = { load: async () => { throw new Error('Milkdown chunk load failed') }, reset: () => {} }
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-fallback' })
    await mountNote('topics/overview.md', { editorLoader: failingLoader, onAction: mem.onAction }, async ({ stageHost, harness }) => {
      await clickAndSettle(buttonByText(stageHost, 'Edit'))
      assert.ok((stageHost.textContent ?? '').includes('Switched to Source mode') && (stageHost.textContent ?? '').includes('Milkdown chunk load failed'))
      const ta = stageHost.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
      assert.ok(ta.value.includes('Vault Overview'))
      await actType(ta, '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
      await actKey(ta, 's', { ctrlKey: true }); await settle()
      const saves = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.ok(saves.length === 1 && String(saves[0]!.input['content']).includes('# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.'))
    })
  })

  test('Real Headless Milkdown createMarkdownWysiwygEditor in happy-dom: image NodeView renders resolved blob URL while keeping pure relative Markdown src, insertImage/insertLink work, and survives StrictMode abort race', async () => {
    const runtimeMod = await preloadMarkdownEditorRuntime()
    const container = document.createElement('div'); document.body.appendChild(container)
    let disposedImages = 0
    try {
      const [userChanges1, userChanges2, selectionStates2]: [string[], string[], MarkdownEditorActiveState[]] = [[], [], []]
      const [abort1, abort2] = [new AbortController(), new AbortController()]
      const p1 = runtimeMod.createMarkdownWysiwygEditor({ container, initialMarkdown: '# First Aborted\n\nStale body.', signal: abort1.signal, onUserMarkdownChange: (md) => userChanges1.push(md) })
      abort1.abort()
      const resolvedMap: Record<string, string> = { '../../assets/2026-12/arch.png': 'blob:milkdown-resolved-arch', '../../assets/2026-12/new.png': 'blob:milkdown-resolved-new' }
      const p2 = runtimeMod.createMarkdownWysiwygEditor({
        container, initialMarkdown: '# Vault Overview\n\n![Arch](../../assets/2026-12/arch.png)', signal: abort2.signal,
        onUserMarkdownChange: (md) => userChanges2.push(md), onSelectionChange: (st) => selectionStates2.push(st),
        resolveImageSrc: async (src) => resolvedMap[src] ? { url: resolvedMap[src], mime: 'image/png', dispose: () => void (disposedImages += 1) } : null,
      })
      const [inst1, inst2] = await Promise.all([p1, p2])
      try {
        await flushMacrotask()
        const pm = container.querySelector<HTMLElement>('.ProseMirror')!
        assert.ok(container.querySelectorAll('.helmx-md-mount').length === 1 && pm !== null && userChanges1.length === 0 && userChanges2.length === 0 && selectionStates2.length >= 1)
        const domImg = pm.querySelector<HTMLImageElement>('img.helmx-md-image')!
        assert.ok(domImg.getAttribute('src') === 'blob:milkdown-resolved-arch' && domImg.getAttribute('data-raw-src') === '../../assets/2026-12/arch.png' && !inst2.getMarkdown().includes('blob:') && inst2.getMarkdown().includes('![Arch](../../assets/2026-12/arch.png)'))
        inst2.insertImage({ src: '../../assets/2026-12/new.png', alt: 'New Diagram' })
        inst2.insertLink({ href: '../../assets/2026-12/spec.pdf', text: 'spec.pdf' })
        await flushMacrotask()
        const finalMd = inst2.getMarkdown()
        assert.ok(finalMd.includes('![New Diagram](../../assets/2026-12/new.png)') && finalMd.includes('[spec.pdf](../../assets/2026-12/spec.pdf)') && !finalMd.includes('blob:'))

        inst2.replaceAllPlainText('See [[Guide#Plan')
        inst2.insertLink({ href: 'guide.md#plan', text: 'Plan', replaceBefore: '[[Guide#Plan'.length })
        assert.equal(inst2.getMarkdown().trim(), 'See [Plan](guide.md#plan)')
        assert.ok(pm.querySelector('a[href="guide.md#plan"]') !== null)
      } finally { inst1.destroy(); inst2.destroy() }
      assert.ok(disposedImages >= 1 && container.querySelectorAll('.helmx-md-mount').length === 0)
    } finally { container.remove() }
  })

  test('StrictMode VaultAssetBlobCache regression: inline image previews resolve in both Reader and WYSIWYG after StrictMode disposeAll() replay and revoke all blob URLs on unmount', async () => {
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const strictContent = '---\ntitle: "StrictMode Image Note"\n---\n\n![系统架构图](../../assets/2026-04/arch-demo.png)'
    const mem = createNotesMemoryActions()
    mem.noteStore[notePath] = { ...mem.noteStore[notePath]!, title: 'StrictMode Image Note', content: strictContent, ...noteLineMeta(strictContent) }

    await withBlobUrlMock('strict-asset', async ({ created, revoked }) => {
      await mountNote(notePath, {
        locale: 'zh-CN', strictMode: true, onAction: mem.onAction,
        onFetchRoute: async (p, init) => (init?.method ?? 'GET').toUpperCase() === 'GET' && p.startsWith('/assets?') && new URL(p, 'http://localhost').searchParams.get('path') === 'assets/2026-04/arch-demo.png' ? makePngResponse('arch-demo.png') : new Response('{}', { status: 404 }),
      }, async ({ stageHost }) => {
        await settle()
        const activeUrl = stageHost.querySelector<HTMLImageElement>('img.test-resolved-md-img')!.getAttribute('src')!
        assert.match(activeUrl, /^blob:strict-asset-/); assert.equal(revoked.includes(activeUrl), false)
        await actClick(buttonByText(stageHost, '编辑')); await waitForProseMirror(stageHost); await settle()
        assert.equal(stageHost.querySelector<HTMLImageElement>('img.helmx-md-image')?.getAttribute('src'), activeUrl)
      })
      assert.ok(created.length >= 1 && created.every((u) => revoked.includes(u)))
    })
  })

  test('Ask AI shortcut: available in the reading menu, passes structured fileRefs with special paths/titles, hides while editing, and preserves split=true', async () => {
    const specialPath = 'inbox/2026-12/架构 & 方案 (v1) 100%.md'
    const mem = createNotesMemoryActions()
    mem.noteStore[specialPath] = makeNoteFixture(specialPath, '架构 [v1]\n草稿', '# 架构 [v1] 草稿\n\nBody.', { size: 64, sha256: 'sha-special-1' })

    await mountNote('topics/overview.md', { isSplit: false, metaRev: 0, onAction: mem.onAction }, async ({ stageHost, harness }) => {
      assert.ok(![...stageHost.querySelectorAll('.helmx-tab-strip-trailing button')].some((b) => (b.textContent ?? '').includes('Ask AI')) && stageHost.querySelector('.notes-doc-menu-trigger') === null)
      await clickTabMenuItem(stageHost, 'Ask AI')
      assert.deepEqual(harness.logs.standbyCalls, [makeStandbyCall('topics/overview.md', 'Vault Overview', 'topics/overview.md', 'screen:builtin:notes/library?path=topics%2Foverview.md')])

      await enterEdit(stageHost); await openDropdownMenu(queryTabMenuBtn(stageHost))
      const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.ok(!items.some((el) => (el.textContent ?? '').includes('Ask AI')))
      assert.notEqual(items.find((el) => (el.textContent ?? '').includes('Reload from disk'))?.getAttribute('aria-disabled'), 'true')
      await actKey(document.activeElement, 'Escape')
    })

    await mountNote(specialPath, { locale: 'zh-CN', isSplit: true, hostedSidebar: false, metaRev: undefined, onAction: mem.onAction }, async ({ stageHost, harness }) => {
      await waitForCondition(() => stageHost.querySelector('button[aria-label="笔记操作"]') !== null || stageHost.querySelector('button[aria-label="Note actions"]') !== null)
      const more = stageHost.querySelector<HTMLButtonElement>('button[aria-label="笔记操作"], button[aria-label="Note actions"]')!
      await openDropdownMenu(more)
      await clickMenuItemByText(stageHost, '问 AI')
      assert.deepEqual(harness.logs.standbyCalls, [makeStandbyCall(specialPath, '架构 [v1] 草稿', specialPath, `screen:builtin:notes/library?path=${encodeURIComponent(specialPath)}`)])
    })
  })

  test('Single-key shortcuts (N/E/A) + focus hand-off (title Enter -> body) + shortcut tooltips', async () => {
    let createSeq = 0
    const mem = createNotesMemoryActions({
      onCreate: (input, store) => {
        createSeq += 1
        const newPath = `${String(input['folder'] ?? '').trim() || 'inbox/2026-12'}/20261204-0953-untitled-${createSeq}.md`
        const created = makeNoteFixture(newPath, `20261204-0953-untitled-${createSeq}`, '---\ntitle: ""\ncaptured_at: "2026-12-04T09:53:00+08:00"\n---\n\n', { modifiedAt: MODIFIED_OVERVIEW_MS + 5000, sha256: `sha-created-${createSeq}` })
        store[newPath] = created; return structuredClone(created)
      },
    })

    await mountNote('topics/overview.md', { onAction: mem.onAction }, async ({ stageHost, harness }) => {
      // With a note open the header carries reader chrome: Edit inline, New Note (N) inside the note actions menu.
      const editBtn = buttonByText(stageHost, 'Edit')
      assert.ok(editBtn.closest('.screen-header') !== null && editBtn.textContent?.trim() === 'Edit' && editBtn.title.includes('(E)'))
      const moreBtn = stageHost.querySelector<HTMLButtonElement>('.screen-header button[aria-label="Note actions"]')!
      await openDropdownMenu(moreBtn)
      const newNoteItem = [...stageHost.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => (el.textContent ?? '').includes('New Note'))!
      assert.equal(newNoteItem.querySelector('kbd')?.textContent?.trim(), 'N')
      await actKey(document.activeElement, 'Escape'); await settle()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)

      await act(async () => dispatchNotesCommand('ask-ai-note'))
      assert.deepEqual(harness.logs.standbyCalls[0], makeStandbyCall('topics/overview.md', 'Vault Overview', 'topics/overview.md', 'screen:builtin:notes/library?path=topics%2Foverview.md'))

      const anchor = [...stageHost.querySelectorAll<HTMLAnchorElement>('.notes-reader-prose-host a')].find((el) => el.textContent === 'Linked Guide')!
      await act(async () => { const r = document.createRange(); r.selectNodeContents(anchor.firstChild!); const s = window.getSelection()!; s.removeAllRanges(); s.addRange(r); document.dispatchEvent(new Event('selectionchange')) })
      assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      await act(async () => dispatchNotesCommand('ask-ai-note'))
      assert.deepEqual(harness.logs.standbyCalls[1], makeStandbyCall('topics/overview.md#L3', 'Vault Overview (L3)', 'topics/overview.md#L3', 'screen:builtin:notes/library?path=topics%2Foverview.md&anchor=L3'))
      assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)

      await act(async () => dispatchNotesCommand('edit-note'))
      const pm = await waitForProseMirror(stageHost); await waitForCondition(() => document.activeElement === pm)

      await act(async () => {
        for (const k of ['n', 'a', 'h']) pm.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
        dispatchNotesCommand('new-note'); dispatchNotesCommand('ask-ai-note'); dispatchNotesCommand('note-history')
      })
      assert.ok(createSeq === 0 && harness.logs.standbyCalls.length === 2 && document.querySelector('.notes-history-window, [data-notes-history-drawer="true"]') === null)

      await clickAndSettle(buttonByText(stageHost, 'Done'))
      await act(async () => dispatchNotesCommand('note-history'))
      await waitForCondition(() => document.querySelector('[role="complementary"], [role="dialog"]') !== null)
      await actKey(document.activeElement ?? document.body, 'Escape'); await settle()

      await act(async () => dispatchNotesCommand('new-note')); await settle()
      assert.equal(createSeq, 1)
      const titleInput = queryTitleInput(stageHost); assert.ok(document.activeElement === titleInput)
      const newPm = await waitForProseMirror(stageHost)
      await actKey(titleInput, 'Enter'); await waitForCondition(() => document.activeElement === newPm)
    })
  })

  test('Shortcut guardrails: ignores editable targets, modifier chords (Ctrl+A/E/N), overlays, and unfocused split panes', async () => {
    const mem = createNotesMemoryActions()
    try {
      await mountNote('topics/overview.md', { onAction: mem.onAction }, async ({ host, stageHost, sidebarSlot, harness }) => {
        for (const init of [{ key: 'a', ctrlKey: true }, { key: 'e', ctrlKey: true }, { key: 'n', ctrlKey: true }, { key: 'a', metaKey: true }, { key: 'e', altKey: true }, { key: 'N', shiftKey: true }]) await actKey(window, init.key, init)
        assert.ok(harness.logs.standbyCalls.length === 0 && harness.logs.actions.filter((a) => a.actionId === 'create').length === 0 && stageHost.querySelector('h1.notes-doc-title') !== null)

        const searchInput = sidebarSlot!.querySelector<HTMLInputElement>('input')!; searchInput.focus()
        for (const k of ['e', 'a', 'n']) await actKey(searchInput, k)
        assert.ok(harness.logs.standbyCalls.length === 0 && harness.logs.actions.filter((a) => a.actionId === 'create').length === 0); searchInput.blur()

        await openDropdownMenu(queryTabMenuBtn(stageHost))
        await act(async () => dispatchNotesCommand('new-note'))
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
        await actKey(document.activeElement, 'Escape'); await flushAct(1)

        const panesWrap = Object.assign(document.createElement('div'), { className: 'helmx-panes has-right' })
        const primaryPane = document.createElement('div'); primaryPane.setAttribute('data-helmx-panel', 'primary')
        const splitPane = document.createElement('div'); splitPane.setAttribute('data-helmx-panel', 'split'); splitPane.setAttribute('data-helmx-panel-focused', 'true')
        host.parentElement!.insertBefore(panesWrap, host); panesWrap.append(primaryPane, splitPane); primaryPane.appendChild(host)

        await act(async () => { dispatchNotesCommand('edit-note', 'primary'); dispatchNotesCommand('ask-ai-note', 'primary'); dispatchNotesCommand('new-note', 'primary') })
        assert.ok(harness.logs.standbyCalls.length === 0 && harness.logs.actions.filter((a) => a.actionId === 'create').length === 0)

        splitPane.removeAttribute('data-helmx-panel-focused'); primaryPane.setAttribute('data-helmx-panel-focused', 'true')
        await act(async () => dispatchNotesCommand('edit-note', 'primary')); await waitForProseMirror(stageHost)
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
      })
    } finally { for (const leftover of [...document.body.querySelectorAll('.helmx-panes')]) leftover.remove() }
  })

  test('Auto-save lifecycle: debounced save keeps Milkdown mounted, coalesces in-flight edits with fresh sha256, pauses on 409, and flushes on tab switch/close', async () => {
    const c = { mounts: 0, destroys: 0 }; const richIdea = 'First body.\n\n---\n\n### 原始记录\n\nRaw ramble preserved.'
    let saveGate: ReturnType<typeof createDeferred<void>> | null = null; let fail409 = false
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha',
      beforeSave: async () => {
        if (saveGate) { const g = saveGate; saveGate = null; await g.promise }
        if (fail409) throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
      },
    })
    mem.noteStore['inbox/2026-04/20260412-1030-idea.md'] = { ...mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!, content: richIdea, ...noteLineMeta(richIdea), sha256: 'sha-0' }

    await withNotesHost({ autoSaveDelayMs: 25, editorLoader: createDomWysiwygLoader(c), onAction: mem.onAction }, { path: 'inbox/2026-04/20260412-1030-idea.md' }, async ({ host, pane, getParams, harness, openNote }) => {
      const stageHost = pane()
      const saves = () => harness.logs.actions.filter((a) => a.actionId === 'save')
      const pm = await enterEdit(stageHost)
      assert.ok(c.mounts === 1 && (pm.textContent ?? '').includes('Raw ramble preserved.'))

      const titleInput = queryTitleInput(stageHost)
      await setWysiwygBody(stageHost, 'Auto saved body v1'); assert.equal(titleInput.disabled, false)
      await waitForCondition(() => saves().length === 1); await flushAct(1)
      assert.ok(c.mounts === 1 && c.destroys === 0 && !titleInput.disabled && (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

      await toggleBoldViaSelectionBar(stageHost); await waitForCondition(() => saves().length === 2); await flushAct(1); assert.ok(pm.isConnected)
      await actClick(stageHost.querySelector('button[aria-label="Undo"]')); await waitForCondition(() => saves().length === 3); await flushAct(1)

      const gate = createDeferred<void>(); saveGate = gate
      await setWysiwygBody(stageHost, 'Coalesce V1'); await waitForCondition(() => saves().length === 4)
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saving'))
      await setWysiwygBody(stageHost, 'Coalesce V2'); await act(async () => gate.resolve())
      await waitForCondition(() => saves().length === 5); await flushAct(1)
      assert.ok(saves()[3]!.input['expectedSha256'] === 'sha-3' && saves()[4]!.input['expectedSha256'] === 'sha-4' && String(saves()[4]!.input['content']).includes('Coalesce V2'))

      await setWysiwygBody(stageHost, 'Flushed On Switch clean body')
      await openNote(); await waitForCondition(() => saves().length === 6)
      assert.ok(String(saves()[5]!.input['content']).includes('Flushed On Switch'))

      await actClick(findTabTrigger(host, 'Quick Architecture Idea')); await flushAct(1)
      fail409 = true; await setWysiwygBody(stageHost, 'Conflict body')
      await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk')); await flushMacrotask(60)
      assert.equal(saves().length, 7)

      await actClick(findTabItem(host, 'Quick Architecture Idea').querySelector('.helmx-tab-strip-close')); await flushAct(1)
      assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))
      await actClick(buttonByText(stageHost, 'Discard changes')); await flushAct(1); assert.equal(getParams()['path'], undefined)

      fail409 = false
      await clickAndSettle(findCardMain(pane(), 'Vault Overview')); await enterEdit(pane())
      await setWysiwygBody(pane(), 'Auto flush before close!')
      await actClick(findTabItem(host, 'Vault Overview').querySelector('.helmx-tab-strip-close'))
      await waitForCondition(() => getParams()['path'] === undefined)
      assert.ok(!host.querySelector('[role="alertdialog"]'))
      assert.deepEqual(saves().slice(7).map((call) => call.input['content']), ['Auto flush before close!'])
    })
  })

  test('Esc saves and returns to reading mode across WYSIWYG and Title (waits for in-flight save, stays in edit on error), while Ctrl+Enter / Cmd+Enter stays in edit mode', async () => {
    let holdSave: ReturnType<typeof createDeferred<void>> | null = null; let failSave = false
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-enter',
      beforeSave: async () => { if (holdSave) { const g = holdSave; holdSave = null; await g.promise }; if (failSave) throw new Error('save rejected') },
    })

    await mountNote('inbox/2026-04/20260412-1030-idea.md', { onAction: mem.onAction }, async ({ stageHost }) => {
      const pm = await enterEdit(stageHost)
      await toggleBoldViaSelectionBar(stageHost)
      // The selection bar stays open after formatting (chained marks); Esc dismisses it before the exit-edit Esc below.
      await actKey(pm, 'Escape'); await settle(); assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)
      await actKey(pm, 'Enter', { ctrlKey: true }); await actKey(pm, 'Enter', { metaKey: true }); await settle()
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null && mem.getSaveSeq() === 0)
      await actKey(pm, 'Escape')
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null); assert.equal(mem.getSaveSeq(), 1)

      const pm2 = await enterEdit(stageHost); const gate = createDeferred<void>(); holdSave = gate
      await setWysiwygBody(stageHost, 'Inflight Step 1'); await actKey(pm2, 's', { ctrlKey: true })
      await setWysiwygBody(stageHost, 'Inflight Step 2'); await actKey(pm2, 'Escape')
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
      await act(async () => gate.resolve()); await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.ok(mem.getSaveSeq() === 3 && mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!.content.includes('Inflight Step 2'))

      await enterEdit(stageHost); const titleInput = queryTitleInput(stageHost)
      await setWysiwygBody(stageHost, 'Body failure check')
      await actKey(titleInput, 'Enter', { ctrlKey: true }); await settle()
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null && mem.getSaveSeq() === 3)
      failSave = true; await actKey(titleInput, 'Escape'); await settle()
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null && (stageHost.textContent ?? '').includes('save rejected'))

      failSave = false; await actKey(titleInput, 'Escape')
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null); assert.equal(mem.getSaveSeq(), 4)
    })
  })

  test('Esc layered exit-edit: inner overlays ([[ completer, link popover) close first, then SelectionAskBar (collapsing selection without exiting), then save & exit (stays on error, IME-safe, stops window propagation, Cmd/Ctrl+Shift+R not hijacked)', async () => {
    let failSave = false
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-esc',
      onAction: (id) => id === 'search' ? { hits: [{ vault: 'default', path: 'topics/overview.md', title: 'Vault Overview', tags: [], excerpt: '', snippet: '', modifiedAt: MODIFIED_IDEA_MS, score: 10 }] } : undefined,
      beforeSave: () => { if (failSave) throw new Error('esc save rejected') },
    })
    let windowEscCount = 0
    const onWindowEsc = (ev: KeyboardEvent): void => { if (ev.key === 'Escape' && !ev.defaultPrevented) windowEscCount += 1 }
    window.addEventListener('keydown', onWindowEsc)
    try {
      await mountNote('inbox/2026-04/20260412-1030-idea.md', { onAction: mem.onAction }, async ({ stageHost }) => {
        const pm = await enterEdit(stageHost)
        assert.equal(buttonByText(stageHost, 'Done').getAttribute('title'), 'Save and return to reading (Esc)')

        await actViaSelectionBar(stageHost, 'link'); await settle()
        assert.ok(stageHost.querySelector('.helmx-md-link-popover') !== null && stageHost.querySelector('button[aria-label="Link"]') === null)
        await actKey(stageHost.querySelector<HTMLButtonElement>('.helmx-md-link-popover button')!, 'Escape'); await settle()
        assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)
        if (stageHost.querySelector('.helmx-md-link-popover')) { await actKey(stageHost.querySelector('.helmx-md-link-popover input'), 'Escape'); await flushAct(1) }

        await setWysiwygBody(stageHost, 'See [[over'); await waitForCondition(() => stageHost.querySelector('[data-notes-link-completer="true"]') !== null)
        assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)
        await actKey(pm, 'Escape'); await settle()
        assert.ok(stageHost.querySelector('[data-notes-link-completer="true"]') === null && stageHost.querySelector('.notes-editor-wrap') !== null)

        // Standalone AI rewrite card & Ctrl+Shift+R shortcut are removed
        await setWysiwygBody(stageHost, 'Ask AI target sentence.')
        const tn = pm.querySelector('p')!.firstChild!
        await act(async () => {
          const r = document.createRange(); r.setStart(tn, 0); r.setEnd(tn, (tn.textContent ?? '').length)
          const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
          document.dispatchEvent(new Event('selectionchange'))
        })
        await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
        const askBtn = stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button')!
        assert.equal(askBtn.title, 'Ask AI')
        assert.ok(stageHost.querySelector('[data-notes-rewrite-card="true"]') === null)

        const modShiftR = new KeyboardEvent('keydown', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true })
        await act(async () => { pm.dispatchEvent(modShiftR) })
        assert.equal(modShiftR.defaultPrevented, false)
        assert.ok(stageHost.querySelector('[data-notes-rewrite-card="true"]') === null)

        // First Esc dismisses SelectionAskBar and stays in edit mode
        await actKey(pm, 'Escape'); await settle()
        assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null && stageHost.querySelector('.notes-editor-wrap') !== null)

        await actKey(pm, 'Escape', { isComposing: true }); await settle(); assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)
        failSave = true; await actKey(pm, 'Escape'); await settle()
        assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null && (stageHost.textContent ?? '').includes('esc save rejected'))

        failSave = false; windowEscCount = 0; await actKey(pm, 'Escape')
        await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null); assert.deepEqual([mem.getSaveSeq(), windowEscCount], [1, 0])

        await enterEdit(stageHost); await actKey(queryTitleInput(stageHost), 'Escape'); await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
        const pm2 = await enterEdit(stageHost); await actKey(pm2, 'Escape'); await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
        assert.equal(windowEscCount, 0)
      })
    } finally { window.removeEventListener('keydown', onWindowEsc) }
  })

  test('Editing UX upgrades: direct Markdown paste rendering in WYSIWYG, filename title rename, and single Copy full note action', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-plain-ux' })
    mem.noteStore['topics/plain-ux.md'] = makeNoteFixture('topics/plain-ux.md', 'plain-ux', 'Initial paragraph.', { sha256: 'sha-plain-ux-1' })

    await mountNote('topics/plain-ux.md', { editorLoader: { load: () => preloadMarkdownEditorRuntime(), reset: () => {} }, onAction: mem.onAction }, async ({ stageHost, harness }) => {
      const pm = await enterEdit(stageHost)
      assert.equal(queryTitleInput(stageHost).value, 'plain-ux')
      await actType(queryTitleInput(stageHost), 'Structured Notes UX')
      const pasteEv = Object.defineProperty(new Event('paste', { bubbles: true, cancelable: true }), 'clipboardData', {
        value: { files: [], items: [], getData: (t: string) => (t === 'text/plain' ? '## Pasted Section\n\n- **Direct** render' : '') },
      })
      await act(async () => { pm.dispatchEvent(pasteEv); await Promise.resolve() })
      assert.ok(pm.querySelector('h2')?.textContent?.includes('Pasted Section') && pm.querySelector('strong')?.textContent === 'Direct')

      await clickAndSettle(buttonByText(stageHost, 'Done'))
      const saved = String(harness.logs.actions.find((a) => a.actionId === 'save')?.input['content'] ?? '')
      assert.ok(!saved.startsWith('---') && saved.includes('## Pasted Section') && saved.includes('**Direct**'))
      assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, { path: 'topics/plain-ux.md', title: 'Structured Notes UX' })

      await withMockClipboard(async (clip) => {
        await openDropdownMenu(queryTabMenuBtn(stageHost))
        assert.equal([...document.body.querySelectorAll('[role="menuitem"]')].some((el) => (el.textContent ?? '').includes('Copy raw source')), false)
        await clickMenuItemByText(document.body, 'Copy full note'); await settle()
        assert.ok(clip.copied.length === 1 && clip.copied[0]!.startsWith('# Structured Notes UX\n\n') && clip.copied[0]!.includes('## Pasted Section'))
      })
    })
  })

  test('Edit-mode live sync: self-save followed by immediate AI edit, IME deferral, TOCTOU dirty conflict with safe reload/overwrite exits, and background 404 preservation', async () => {
    let metaRev = 1; const notePath = 'topics/overview.md'
    let holdRead: ReturnType<typeof createDeferred<void>> | null = null; let failRead404 = false
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-save',
      onAction: async (id, input, store) => {
        if (id !== 'read') return undefined
        if (holdRead) { const g = holdRead; holdRead = null; await g.promise }
        if (failRead404) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 })
        return structuredClone(store[String(input['path'] ?? '')])
      },
      beforeSave: (input, store) => {
        const cur = store[String(input['path'] ?? '')]!
        if (input['expectedSha256'] !== undefined && input['expectedSha256'] !== cur.sha256) throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
        metaRev += 1; setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
      },
    })

    await mountNote(notePath, { metaRev, onAction: mem.onAction }, async ({ stageHost, rerender, harness }) => {
      const bump = async (content: string, sha256: string) => {
        mem.noteStore[notePath] = { ...mem.noteStore[notePath]!, content, ...noteLineMeta(content), sha256, modifiedAt: Date.now(), size: content.length }
        metaRev += 1; setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] }); await rerender()
      }
      const pm = await enterEdit(stageHost)
      await setWysiwygBody(stageHost, 'Local saved paragraph'); await actKey(pm, 's', { ctrlKey: true }); await rerender(); await settle()
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

      await bump('Local saved paragraph\n\nAppended immediately by AI.', 'sha-ai-1')
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Appended immediately by AI.'))
      assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

      await act(async () => pm.dispatchEvent(new Event('compositionstart', { bubbles: true })))
      await bump('Updated during cancelled IME', 'sha-ai-ime-cancel'); await settle()
      assert.equal(getWysiwygBody(stageHost).includes('Updated during cancelled IME'), false)
      await act(async () => pm.dispatchEvent(new Event('compositionend', { bubbles: true })))
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Updated during cancelled IME'))

      await act(async () => pm.dispatchEvent(new Event('compositionstart', { bubbles: true })))
      await bump('Updated during committed IME', 'sha-ai-ime-commit'); await settle()
      await setWysiwygBody(stageHost, '中文已上屏草稿')
      await act(async () => pm.dispatchEvent(new Event('compositionend', { bubbles: true })))
      await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
      assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿')

      await actClick(buttonByText(stageHost, 'Reload latest')); assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))
      await actClick(buttonByText(stageHost, 'Keep editing')); assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿')

      await actClick(buttonByText(stageHost, 'Compare changes'))
      await waitForCondition(() => document.body.querySelector('[role="dialog"]')?.textContent?.includes('Updated during committed IME') === true)
      await actClick(buttonByText(document.body.querySelector('[role="dialog"]')!, 'Overwrite with my changes'))
      await waitForCondition(() => !(stageHost.textContent ?? '').includes('Modified on disk'))
      assert.ok(harness.logs.actions.filter((a) => a.actionId === 'save').at(-1)?.input['expectedSha256'] === 'sha-ai-ime-commit' && mem.noteStore[notePath]!.content === '中文已上屏草稿')

      const readGate = createDeferred<void>(); holdRead = readGate
      await bump('Remote edit racing with user typing', 'sha-race-remote'); await setWysiwygBody(stageHost, 'User started typing mid-read')
      await act(async () => readGate.resolve()); await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
      assert.equal(getWysiwygBody(stageHost), 'User started typing mid-read')

      await actClick(buttonByText(stageHost, 'Reload latest'))
      await actClick([...stageHost.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Reload latest').at(-1))
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Remote edit racing with user typing'))
      assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

      await setWysiwygBody(stageHost, 'Draft preserved despite external 404')
      failRead404 = true; metaRev += 1; setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] }); await rerender(); await settle()
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null && getWysiwygBody(stageHost) === 'Draft preserved despite external 404')
      assert.match(stageHost.textContent!, /moved or been deleted/)
      await actClick(buttonByText(stageHost, 'Save as new note'))
      assert.equal(harness.logs.actions.findLast((a) => a.actionId === 'create')?.input['content'], 'Draft preserved despite external 404')
    })
  })

  test('Reading <-> Editing viewport anchor preserves block position with sticky toolbar compensation and loading minHeight guard', async () => {
    const anchorMod = (await importBuiltinClientModule('builtin:notes', 'viewport-anchor.ts')) as {
      captureNoteViewportSnapshot: (s: HTMLElement | null, mode: 'read' | 'edit') => { block: { tag: string; textKey: string; blockIndex: number; totalBlocks: number; offsetFromVisibleTop: number } | null } | null
      restoreNoteViewportSnapshot: (s: HTMLElement | null, mode: 'read' | 'edit', snap: unknown) => { matchedBlockEl: HTMLElement | null; appliedScrollTop: number }
      computeEditorFocusTarget: (res: unknown, snap: unknown) => { point: { clientX: number; clientY: number }; avoidCodeBlockPreview: boolean } | null
    }
    const mk = (tag: string, text?: string, cls?: string): HTMLElement => Object.assign(document.createElement(tag), { ...(cls ? { className: cls } : {}), ...(text !== undefined ? { textContent: text } : {}) })
    const scroller = mk('div'); Object.defineProperties(scroller, { clientHeight: { configurable: true, value: 600 }, scrollHeight: { configurable: true, value: 2400 } })
    scroller.scrollTop = 900; mockRect(scroller, 100, 600, 0, 720)

    const readHost = mk('div', undefined, 'notes-reader-prose-host')
    const fmCard = mk('section', undefined, 'md-frontmatter-card'); const fmPre = mk('pre', 'owner: alice\ntier: fast', 'md-frontmatter-block'); fmCard.appendChild(fmPre)
    const readP1 = mk('p', 'Repeated section'); const readList = mk('ul'); const readLi = mk('li', 'Tight list item in reading view'); readList.appendChild(readLi)
    const readP2 = mk('p', 'Repeated section'); readHost.append(fmCard, readP1, readList, readP2); scroller.appendChild(readHost)
    mockRect(fmPre, 105, 36); mockRect(readP1, -300, 40); mockRect(readLi, 110, 32); mockRect(readP2, 320, 60)

    const readSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'read')!
    assert.deepEqual([readSnap.block?.tag, readSnap.block?.textKey, readSnap.block?.blockIndex, readSnap.block?.totalBlocks, readSnap.block?.offsetFromVisibleTop], ['text', 'Tight list item in reading view', 1, 3, 10])

    scroller.replaceChildren(); const toolbar = mk('div', undefined, 'helmx-md-toolbar'); mockRect(toolbar, 100, 40, 0, 720)
    const pmHost = mk('div', undefined, 'helmx-md-prosemirror')
    const [editP1, editList, editLi, editLiP, editP2] = [mk('p', 'Repeated section'), mk('ul'), mk('li'), mk('p', 'Tight list item in reading view'), mk('p', 'Repeated section')]
    editLi.appendChild(editLiP); editList.appendChild(editLi); pmHost.append(editP1, editList, editP2); scroller.append(toolbar, pmHost)
    scroller.scrollTop = 0
    const syncEditRects = () => { mockRect(editP1, 800 - scroller.scrollTop, 40); mockRect(editLiP, 1250 - scroller.scrollTop, 32); mockRect(editP2, 1460 - scroller.scrollTop, 60) }
    syncEditRects()

    const editRestored = anchorMod.restoreNoteViewportSnapshot(scroller, 'edit', readSnap)
    assert.ok(editRestored.matchedBlockEl === editLiP && editRestored.appliedScrollTop === 1100); syncEditRects()
    const focusTarget = anchorMod.computeEditorFocusTarget(editRestored, readSnap)!
    assert.ok(focusTarget.avoidCodeBlockPreview && focusTarget.point.clientY >= 152 && anchorMod.captureNoteViewportSnapshot(scroller, 'edit') !== null)

    scroller.scrollTop = 1100; syncEditRects()
    const exitSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'edit')!
    assert.ok(exitSnap.block?.textKey === 'Tight list item in reading view' && exitSnap.block?.offsetFromVisibleTop === 10)
    scroller.replaceChildren(readHost); scroller.scrollTop = 0; mockRect(readLi, 1010, 32)
    const backToRead = anchorMod.restoreNoteViewportSnapshot(scroller, 'read', exitSnap)
    assert.ok(backToRead.matchedBlockEl === readLi && backToRead.appliedScrollTop === 900)

    const focusCalls: FocusCallRecord[] = []; const baseLoader = createDomWysiwygLoader({ mounts: 0, destroys: 0, focusCalls })
    let editorGate: ReturnType<typeof createDeferred<void>> | null = null
    const gatedLoader: MarkdownEditorLoader = { reset: () => baseLoader.reset(), load: async () => { if (editorGate) { const g = editorGate; editorGate = null; await g.promise }; return baseLoader.load() } }
    const longBody = Array.from({ length: 18 }, (_, i) => `Section ${i + 1} paragraph content for long reading.`).join('\n\n')
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'; const mem = createNotesMemoryActions({ shaPrefix: 'sha-long' })
    mem.noteStore[notePath] = { ...mem.noteStore[notePath]!, content: longBody, ...noteLineMeta(longBody), sha256: 'sha-long-1' }

    await mountNote(notePath, { editorLoader: gatedLoader, onAction: mem.onAction }, async ({ stageHost }) => {
      const [readerBody, paper] = [stageHost.querySelector<HTMLDivElement>('.notes-reader-body')!, stageHost.querySelector<HTMLDivElement>('.notes-reader-paper')!]
      Object.defineProperties(readerBody, { clientHeight: { configurable: true, value: 500 }, scrollHeight: { configurable: true, value: 2500 } })
      mockRect(readerBody, 40, 500, 0, 760); readerBody.scrollTop = 1000
      const gate = createDeferred<void>(); editorGate = gate
      await actClick(buttonByText(stageHost, 'Edit')); assert.equal(paper.style.minHeight, '2500px'); assert.equal(readerBody.scrollTop, 1000)

      await act(async () => gate.resolve()); await waitForProseMirror(stageHost)
      assert.equal(paper.style.minHeight, ''); assert.ok(readerBody.scrollTop === 1000 && focusCalls.length === 1 && focusCalls[0]!.kind === 'focusAtPoint' && focusCalls[0]!.avoidCodeBlockPreview === true)

      readerBody.scrollTop = 1200; await actClick(buttonByText(stageHost, 'Done'))
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null); assert.equal(readerBody.scrollTop, 1200)

      focusCalls.length = 0; readerBody.scrollTop = 0; await enterEdit(stageHost); assert.deepEqual(focusCalls, [{ kind: 'focus', pos: 'start' }])
      await actClick(buttonByText(stageHost, 'Done')); await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)

      focusCalls.length = 0; readerBody.scrollTop = 600
      const targetPara = mk('p', 'Section 6 paragraph content for long reading.'); stageHost.querySelector('.notes-reader-prose-host .notes-markdown-body')!.appendChild(targetPara)
      await act(async () => { targetPara.dispatchEvent(new Event('pointerdown', { bubbles: true })); targetPara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 210, clientY: 240 })) }); await flushAct(2)
      assert.ok(focusCalls.length === 0 && stageHost.querySelector('.notes-reader-prose-host') !== null)

      await act(async () => stageHost.querySelector('h1.notes-doc-title')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))); await flushAct(2)
      assert.ok(document.activeElement !== queryTitleInput(stageHost) && queryTitleInput(stageHost) === null && focusCalls.length === 0)
    })
  })

  test('Note links use the same picker and Markdown targets from / and [[; dismissing / leaves the editor clean', async () => {
    const sourcePath = 'topics/empty.md'
    const target = { vault: 'default', path: 'topics/linked.md', title: 'Linked Guide' }
    const remote = { vault: 'work', path: 'guides/Remote.md', title: 'Remote Guide' }
    const mem = createNotesMemoryActions({
      onAction: (id, input) => id === 'search' ? { hits: input['query'] === 'Remote' ? [remote] : [target] } : undefined,
    })
    mem.noteStore[sourcePath] = makeNoteFixture(sourcePath, 'empty', '', { sha256: 'sha-empty-1' })
    await mountNote(sourcePath, { locale: 'zh-CN', onAction: mem.onAction }, async ({ stageHost }) => {
      await clickAndSettle(buttonByText(stageHost, '编辑')); const pm = await waitForProseMirror(stageHost)
      const ph = pm.getAttribute('data-placeholder') ?? ''
      assert.ok(pm.getAttribute('data-empty') === 'true' && ph.includes('/') && !EMOJI_RE.test(ph))
      const slashMenu = '[data-md-slash-menu="true"]'
      const picker = '[data-notes-link-completer="true"]'
      const searchInput = () => stageHost.querySelector<HTMLInputElement>(`${picker} input[aria-label="搜索笔记"]`)
      const typeSlash = async (text: string) => {
        await setWysiwygBody(stageHost, text)
        await waitForCondition(() => stageHost.querySelector(slashMenu) !== null)
        assert.equal(stageHost.querySelectorAll(slashMenu).length, 1)
      }

      await typeSlash('/引用')
      await actKey(pm, 'Enter')
      await waitForCondition(() => searchInput() !== null)
      assert.ok(stageHost.querySelector(slashMenu) === null)
      await actKey(searchInput()!, 'Escape')
      await waitForCondition(() => stageHost.querySelector(picker) === null)
      assert.ok(stageHost.contains(pm), 'Escape keeps the note in edit mode')
      assert.equal(getWysiwygBody(stageHost).trim(), '')

      await typeSlash('原有正文\n\n/')
      await actClick([...stageHost.querySelectorAll(`${slashMenu} [role="option"]`)].find((el) => el.textContent?.includes('插入笔记链接'))!)
      await waitForCondition(() => searchInput() !== null)
      await actType(searchInput()!, 'Remote')
      await waitForCondition(() => stageHost.querySelector(`${picker} [role="option"]`)?.textContent?.includes('Remote Guide') === true)
      await actKey(searchInput()!, 'Enter')
      await waitForCondition(() => stageHost.querySelector(picker) === null)
      assert.equal(getWysiwygBody(stageHost).trim(), '原有正文\n\n[Remote Guide](screen:builtin:notes/library?vault=work&path=guides%2FRemote.md)')

      await setWysiwygBody(stageHost, '参见 [[Linked')
      await waitForCondition(() => stageHost.querySelector(`${picker} [role="option"]`) !== null)
      assert.ok(searchInput() === null)
      await actKey(pm, 'Enter')
      assert.equal(getWysiwygBody(stageHost).trim(), '参见 [Linked Guide](linked.md)')
    })
  })

  test('Chapter links select the exact note and preserve heading IDs in same-vault and cross-vault Markdown', async () => {
    const sourcePath = 'topics/source.md'
    const local = { vault: 'default', path: 'topics/plan.md', title: 'Plan' }
    const remote = { vault: 'work', path: 'guides/Plan.md', title: 'Plan' }
    const mem = createNotesMemoryActions({
      onAction: (id, input) => {
        if (id === 'search') return { hits: [local, remote] }
        if (id === 'read' && input['path'] === remote.path && input['vault'] === remote.vault) {
          return makeNoteFixture(remote.path, remote.title, '## Release plan\n\nRemote instructions.')
        }
        return undefined
      },
    })
    mem.noteStore[sourcePath] = makeNoteFixture(sourcePath, 'source', '')
    mem.noteStore[local.path] = makeNoteFixture(local.path, local.title, '## 实施方案\n\nFirst.\n\n## 实施方案\n\nSecond.')
    await mountNote(sourcePath, { onAction: mem.onAction }, async ({ stageHost, harness }) => {
      const pm = await enterEdit(stageHost)
      const picker = '[data-notes-link-completer="true"]'
      const options = () => [...stageHost.querySelectorAll(`${picker} [role="option"]`)]
      await setWysiwygBody(stageHost, 'See [[Plan#实施')
      await waitForCondition(() => options().length === 2 && options()[0]?.textContent?.includes('topics/plan.md') === true)
      assert.ok(!harness.logs.actions.some((action) => action.actionId === 'read' && action.input['path'] === local.path))
      await actKey(pm, 'Enter')
      await waitForCondition(() => options()[1]?.textContent?.includes('L5') === true)
      await actKey(pm, 'ArrowDown')
      await actKey(pm, 'Enter')
      assert.equal(getWysiwygBody(stageHost).trim(), `See [实施方案](plan.md#${encodeURIComponent('实施方案-1')})`)

      await setWysiwygBody(stageHost, '/link-note')
      await waitForCondition(() => stageHost.querySelector('[data-md-slash-menu="true"]') !== null)
      await actKey(pm, 'Enter')
      await waitForCondition(() => options().length === 2)
      const sectionButtons = stageHost.querySelectorAll(`${picker} button[aria-label^="Choose section"]`)
      await actClick(sectionButtons[1]!)
      await waitForCondition(() => options()[1]?.textContent?.includes('Release plan') === true)
      assert.ok(options()[0]?.textContent?.includes('Link to whole note'))
      await actClick(options()[1]!)
      assert.equal(getWysiwygBody(stageHost).trim(), '[Release plan](screen:builtin:notes/library?vault=work&path=guides%2FPlan.md&anchor=release-plan)')
    })
  })

  test('Notes edit mode exposes Find & replace inside the ... dropdown menu (not formatting toolbar), expands replace, and closes on first Escape', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-find-esc' })
    await mountNote('inbox/2026-04/20260412-1030-idea.md', { onAction: mem.onAction }, async ({ stageHost }) => {
      await enterEdit(stageHost)
      assert.ok(stageHost.querySelector('.helmx-md-toolbar button[aria-label="Find & replace"]') === null)
      await clickTabMenuItem(stageHost, 'Find & replace')
      await waitForCondition(() => stageHost.querySelector('[data-md-find-bar="true"]') !== null)
      const findInput = stageHost.querySelector<HTMLInputElement>('input[aria-label="Find text"]')!
      assert.ok(findInput !== null && stageHost.querySelector('input[aria-label="Replacement text"]') !== null)
      await actKey(findInput, 'Escape'); await waitForCondition(() => stageHost.querySelector('[data-md-find-bar="true"]') === null)
      assert.ok(queryTitleInput(stageHost) !== null)
      await actKey(stageHost.querySelector<HTMLElement>('.helmx-md-prosemirror')!, 'Escape')
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
    })
  })

  test('Edit-mode unified SelectionAskBar: saves body & title, preserves reading viewport, opens @notes standby with exact final line ref or excerpt fallback (and ignores IME/non-prose)', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-ask-edit' })
    const selectInProseMirror = async (pm: HTMLElement, text: string) => {
      const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
      let node: Node | null = null
      let offset = -1
      while ((node = walker.nextNode()) !== null) {
        const idx = (node.textContent ?? '').indexOf(text)
        if (idx !== -1) { offset = idx; break }
      }
      assert.ok(node !== null && offset !== -1, `Expected "${text}" in ProseMirror`)
      await act(async () => {
        const range = document.createRange()
        range.setStart(node!, offset)
        range.setEnd(node!, offset + text.length)
        const rects = [makeRect(140, 20, { top: 180, left: 120 })]
        range.getClientRects = () => ({ length: rects.length, item: (i: number) => rects[i] ?? null, [Symbol.iterator]: function* () { yield* rects } }) as unknown as DOMRectList
        range.getBoundingClientRect = () => rects[0]!
        const sel = window.getSelection()!
        sel.removeAllRanges()
        sel.addRange(range)
        document.dispatchEvent(new Event('selectionchange'))
      })
    }

    await mountNote('topics/overview.md', { onAction: mem.onAction }, async ({ stageHost, getParams, harness }) => {
      const readerBody = stageHost.querySelector<HTMLDivElement>('.notes-reader-body')!
      Object.defineProperties(readerBody, { clientHeight: { configurable: true, value: 500 }, scrollHeight: { configurable: true, value: 2000 } })
      mockRect(readerBody, 40, 500, 0, 760)

      const pm = await enterEdit(stageHost)
      await setWysiwygBody(stageHost, '# Renamed Overview\n\nFirst paragraph.\n\nUnique caching rule for line five.')
      await actType(queryTitleInput(stageHost), 'Renamed Overview')
      readerBody.scrollTop = 640

      // IME composition suppresses SelectionAskBar inside contenteditable
      await act(async () => pm.dispatchEvent(new Event('compositionstart', { bubbles: true })))
      await selectInProseMirror(pm, 'Unique caching rule for line five.')
      assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)
      await act(async () => { pm.dispatchEvent(new Event('compositionend', { bubbles: true })); document.dispatchEvent(new Event('selectionchange')) })
      await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)

      // Typing 'a' in contenteditable does not trigger reading-mode Ask AI command
      const aEv = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
      await act(async () => { pm.dispatchEvent(aEv) })
      assert.equal(aEv.defaultPrevented, false)
      assert.equal(harness.logs.standbyCalls.length, 0)

      // Clicking Ask AI saves latest body + renames title, exits edit preserving scrollTop, and opens @notes split standby referencing final path#L5
      await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.equal(getParams()['path'], 'topics/Renamed Overview.md')
      assert.equal(readerBody.scrollTop, 640)
      assert.deepEqual(harness.logs.standbyCalls, [
        makeStandbyCall('topics/Renamed Overview.md#L5', 'Renamed Overview (L5)', 'topics/Renamed Overview.md#L5', 'screen:builtin:notes/library?path=topics%2FRenamed%20Overview.md&anchor=L5'),
      ])

      // Duplicate text cannot be uniquely located -> falls back to excerpt quote (no auto-send)
      const pm2 = await enterEdit(stageHost)
      await setWysiwygBody(stageHost, 'Repeated sentence here.\n\nRepeated sentence here.')
      await selectInProseMirror(pm2, 'Repeated sentence here.')
      await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.deepEqual(harness.logs.standbyCalls[1], {
        profileId: 'notes',
        options: {
          split: true,
          references: [{ provider: 'builtin:notes', id: 'topics/Renamed Overview.md', label: 'Renamed Overview', hint: 'topics/Renamed Overview.md', icon: 'file-text', target: 'screen:builtin:notes/library?path=topics%2FRenamed%20Overview.md' }],
          appendText: '> Repeated sentence here.\n\n',
        },
      })
    })
  })

  test('Edit-mode SelectionAskBar failure paths: save error, 409 conflict, and rename failure preserve draft & edit mode without opening assistant', async () => {
    let mode: 'save-err' | 'conflict-409' | 'rename-409' = 'save-err'
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-fail',
      beforeSave: () => {
        if (mode === 'save-err') throw new Error('disk full')
        if (mode === 'conflict-409') throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
      },
      onRename: () => {
        if (mode === 'rename-409') throw Object.assign(new Error('already exists'), { code: 'already_exists', status: 409 })
        return undefined
      },
    })

    await mountNote('topics/overview.md', { onAction: mem.onAction }, async ({ stageHost, harness }) => {
      const pm = await enterEdit(stageHost)
      const selectAllP = async () => {
        const tn = pm.querySelector('p')!.firstChild!
        await act(async () => {
          const r = document.createRange(); r.setStart(tn, 0); r.setEnd(tn, (tn.textContent ?? '').length)
          const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
          document.dispatchEvent(new Event('selectionchange'))
        })
        await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      }

      // 1. Save error -> stays in edit, keeps draft, no standby
      await setWysiwygBody(stageHost, 'Draft preserved on save error.')
      await selectAllP()
      await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null && getWysiwygBody(stageHost) === 'Draft preserved on save error.' && (stageHost.textContent ?? '').includes('disk full'))
      assert.equal(harness.logs.standbyCalls.length, 0)

      // 2. External 409 conflict -> stays in edit, keeps draft, no standby
      mode = 'conflict-409'
      await setWysiwygBody(stageHost, 'Draft preserved on 409 conflict.')
      await selectAllP()
      await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null && getWysiwygBody(stageHost) === 'Draft preserved on 409 conflict.' && (stageHost.textContent ?? '').includes('Modified on disk'))
      assert.equal(harness.logs.standbyCalls.length, 0)

      // 3. Rename 409 already_exists -> stays in edit, keeps title & body draft, no standby
      mode = 'rename-409'
      await setWysiwygBody(stageHost, 'Saved body before rename failure.')
      await actType(queryTitleInput(stageHost), 'linked')
      await selectAllP()
      await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null && queryTitleInput(stageHost).value === 'linked' && (stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists'))
      assert.equal(harness.logs.standbyCalls.length, 0)
    })
  })

  test('Edit-mode concurrency races: blur rename in-flight + typing (Chrome repro), in-flight rename + Ask AI handoff, and typing during save + duplicate click guard', async () => {
    let renameGate: ReturnType<typeof createDeferred<void>> | null = null
    let saveGate: ReturnType<typeof createDeferred<void>> | null = null
    const mem = createNotesMemoryActions({
      shaPrefix: 'sha-race',
      beforeSave: async () => {
        if (saveGate) { const g = saveGate; saveGate = null; await g.promise }
      },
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

    await mountNote('topics/overview.md', { autoSaveDelayMs: 25, onAction: mem.onAction }, async ({ stageHost, getParams, harness }) => {
      // Case 1: Blur rename in-flight -> user types in body -> NO save to old path -> rename resolves -> new text preserved & auto-saves to new path
      const pm = await enterEdit(stageHost)
      const titleInput = queryTitleInput(stageHost)
      const gate1 = createDeferred<void>(); renameGate = gate1
      await actType(titleInput, 'Blur Renamed')
      await act(async () => { titleInput.focus(); pm.focus() })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'rename').length === 1)

      await setWysiwygBody(stageHost, '# Blur Renamed\n\nTyped while rename in flight.')
      await flushMacrotask(60)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save' && a.input['path'] === 'topics/overview.md').length, 0)

      await act(async () => gate1.resolve())
      await waitForCondition(() => getParams()['path'] === 'topics/Blur Renamed.md')
      assert.equal(getWysiwygBody(stageHost), '# Blur Renamed\n\nTyped while rename in flight.')
      await waitForCondition(() => mem.noteStore['topics/Blur Renamed.md']?.content.includes('Typed while rename in flight.') === true)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save' && a.input['path'] === 'topics/overview.md').length, 0)

      // Case 2: Blur rename in-flight -> user types + selects text + clicks Ask AI -> waits for rename, saves to FINAL path, exits edit, opens standby ONCE with final path
      const titleInput2 = queryTitleInput(stageHost)
      const gate2 = createDeferred<void>(); renameGate = gate2
      await actType(titleInput2, 'Final Ask Target')
      await act(async () => { titleInput2.focus(); pm.focus() })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'rename').length === 2)

      await setWysiwygBody(stageHost, '# Final Ask Target\n\nFreshly typed selected line.')
      const tn = pm.querySelector('p')!.firstChild!
      const idx = (tn.textContent ?? '').indexOf('Freshly typed selected line.')
      await act(async () => {
        const r = document.createRange(); r.setStart(tn, idx); r.setEnd(tn, idx + 'Freshly typed selected line.'.length)
        const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      const askBtn = stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button')!
      await actClick(askBtn)
      assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)
      assert.equal(harness.logs.standbyCalls.length, 0)

      await act(async () => gate2.resolve())
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.equal(getParams()['path'], 'topics/Final Ask Target.md')
      assert.equal(mem.noteStore['topics/Final Ask Target.md']?.content, '# Final Ask Target\n\nFreshly typed selected line.')
      assert.deepEqual(harness.logs.standbyCalls, [
        makeStandbyCall('topics/Final Ask Target.md#L3', 'Final Ask Target (L3)', 'topics/Final Ask Target.md#L3', 'screen:builtin:notes/library?path=topics%2FFinal%20Ask%20Target.md&anchor=L3'),
      ])

      // Case 3: Body and title edits made during the handoff save are committed before it opens the assistant.
      const pm3 = await enterEdit(stageHost)
      const gate3 = createDeferred<void>(); saveGate = gate3
      await setWysiwygBody(stageHost, '# Final Ask Target\n\nVersion one during save.')
      const tn3 = pm3.querySelector('p')!.firstChild!
      const idx3 = (tn3.textContent ?? '').indexOf('Version one during save.')
      await act(async () => {
        const r = document.createRange(); r.setStart(tn3, idx3); r.setEnd(tn3, idx3 + 'Version one during save.'.length)
        const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
        document.dispatchEvent(new Event('selectionchange'))
      })
      await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
      await actClick(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
      await setWysiwygBody(stageHost, '# Final Ask Target\n\nVersion one during save.\n\nVersion two typed mid-save.')
      const titleInput3 = queryTitleInput(stageHost)
      await actType(titleInput3, 'Intermediate Title')
      await act(async () => { titleInput3.focus(); pm3.focus() })
      await actType(titleInput3, 'Latest Title')
      // Duplicate trigger via Done button while completing is ignored
      await actClick(buttonByText(stageHost, 'Done'))
      await act(async () => gate3.resolve())
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.equal(getParams()['path'], 'topics/Latest Title.md')
      assert.equal(mem.noteStore['topics/Latest Title.md']?.content, '# Final Ask Target\n\nVersion one during save.\n\nVersion two typed mid-save.')
      assert.equal(harness.logs.standbyCalls.length, 2)
      assert.deepEqual(harness.logs.standbyCalls[1], makeStandbyCall('topics/Latest Title.md#L3', 'Latest Title (L3)', 'topics/Latest Title.md#L3', 'screen:builtin:notes/library?path=topics%2FLatest%20Title.md&anchor=L3'))
    })
  })

  test('Real Headless Milkdown contenteditable SelectionAskBar: excludes codeblock header chrome and cites final secondary vault/path/line', async () => {
    const workPath = 'specs/cache.md'
    const initialMd = '```ts\nconst ttl = 60\n```\n\nUse **two-tier** lookup for hot keys.'
    const workNotes: Record<string, ReturnType<typeof makeNoteFixture>> = {
      [workPath]: makeNoteFixture(workPath, 'cache', initialMd, { sha256: 'sha-work-1' }),
    }
    const mem = createNotesMemoryActions({
      notes: workNotes,
      shaPrefix: 'sha-work',
      onAction: (id) => {
        if (id === 'vaults') return { vaults: [makeVault('default', 'Default Vault', '/tmp-vault/notes'), makeVault('work', 'Work Docs', '/tmp-vault/work')] }
        return undefined
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, editorLoader: { load: () => preloadMarkdownEditorRuntime(), reset: () => {} }, onAction: mem.onAction },
      { vault: 'work', path: workPath },
      async ({ stageHost, harness }) => {
        const pm = await enterEdit(stageHost)
        assert.equal(pm.getAttribute('contenteditable'), 'true')

        // Selecting text inside non-prose codeblock header chrome does NOT show SelectionAskBar
        const langText = pm.querySelector('.helmx-md-codeblock-lang-text')?.firstChild
        assert.ok(langText !== null && langText !== undefined)
        await act(async () => {
          const r = document.createRange(); r.setStart(langText!, 0); r.setEnd(langText!, (langText!.textContent ?? '').length)
          const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
          document.dispatchEvent(new Event('selectionchange'))
        })
        assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)

        // Selecting formatted prose across strong element in real Milkdown contenteditable opens SelectionAskBar and cites work vault + renamed path + exact line
        await actType(queryTitleInput(stageHost), 'Cache Spec')
        const para = [...pm.querySelectorAll('p')].find((p) => (p.textContent ?? '').includes('two-tier'))!
        assert.ok(para !== undefined)
        await act(async () => {
          const r = document.createRange(); r.selectNodeContents(para)
          const rects = [makeRect(180, 20, { top: 200, left: 100 })]
          r.getClientRects = () => ({ length: rects.length, item: (i: number) => rects[i] ?? null, [Symbol.iterator]: function* () { yield* rects } }) as unknown as DOMRectList
          r.getBoundingClientRect = () => rects[0]!
          const sel = window.getSelection()!; sel.removeAllRanges(); sel.addRange(r)
          document.dispatchEvent(new Event('selectionchange'))
        })
        await waitForCondition(() => stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
        await clickAndSettle(stageHost.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button'))
        await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
        assert.deepEqual(harness.logs.standbyCalls, [
          makeStandbyCall('work:specs/Cache Spec.md#L5', 'Cache Spec (L5)', 'Work Docs · specs/Cache Spec.md#L5', 'screen:builtin:notes/library?vault=work&path=specs%2FCache%20Spec.md&anchor=L5'),
        ])
      },
    )
  })
})
