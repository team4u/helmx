/**
 * `builtin:notes` client DOM tests — WYSIWYG integration, Milkdown image NodeView, BlobCache StrictMode, shortcuts, and auto-save.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import { act } from 'react'
import { preloadMarkdownEditorRuntime, type MarkdownEditorActiveState, type MarkdownEditorLoader } from '@helmx/ui'
import { importBuiltinClientModule, setBuiltinClientStub } from './helpers/builtin-clients.js'
import {
  EMOJI_RE,
  MODIFIED_IDEA_MS,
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
  createNotesMemoryActions,
  enterEdit,
  findTabItem,
  findTabTrigger,
  flushAct,
  flushMacrotask,
  getWysiwygBody,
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

const dispatchNotesCommand = (
  commandId: 'new-note' | 'edit-note' | 'ask-ai-note' | 'note-history',
  panel: 'primary' | 'split' = 'primary',
): void => {
  window.dispatchEvent(
    new CustomEvent('helmx:shortcut', {
      detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:notes', commandId },
    }),
  )
}

const mockRect = (el: HTMLElement, top: number, height: number, left = 24, width = 640): void => {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top,
      bottom: top + height,
      left,
      right: left + width,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }),
  })
}

const queryTitleInput = (scope: ParentNode): HTMLTextAreaElement =>
  scope.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement

const queryTabMenuBtn = (scope: ParentNode): HTMLButtonElement =>
  scope.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement

describe('notes-client-editor', () => {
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

  test('WYSIWYG editor integration: pure WYSIWYG (no Source toggle), filename title rename, inline editable ### 原始记录, and Mod+S single-fire save', async () => {
    const richContent =
      'Separate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.'
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-idea-saved' })
    mem.noteStore['inbox/2026-04/20260412-1030-idea.md'] = {
      ...mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!,
      content: richContent,
    }

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'inbox/2026-04/20260412-1030-idea.md' },
      async ({ stageHost, getParams, harness }) => {
        const pm = await enterEdit(stageHost)
        assert.equal(EMOJI_RE.test(stageHost.textContent ?? ''), false, 'WYSIWYG editor must render zero Emoji')
        assert.ok(
          stageHost.querySelector('.helmx-md-toolbar-mode') === null,
          'Notes editor must omit WYSIWYG/Source toggle',
        )
        assert.ok(stageHost.querySelector('.notes-autosave-status') === null, 'initial WYSIWYG mount must not be dirty')
        assert.equal(buttonByText(stageHost, 'Done').disabled, false, 'Done stays enabled even when clean')
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'editing mode must hide read-only doc header')
        assert.ok(
          stageHost.querySelector('.notes-wysiwyg-footer') === null,
          'permanent shortcut footer must be removed',
        )

        for (const label of [
          'Heading 1',
          'Heading 2',
          'Heading 3',
          'Blockquote',
          'Code block',
          'Insert table',
          'Horizontal rule',
        ]) {
          assert.ok(stageHost.querySelector(`button[aria-label="${label}"]`) !== null)
        }

        assert.equal(stageHost.querySelectorAll('.notes-raw-record-toggle').length, 0)
        assert.equal(stageHost.querySelectorAll('.notes-wysiwyg-raw-toggle').length, 0)
        assert.ok((pm.textContent ?? '').includes('Original spoken ramble verbatim.'))

        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        await actClick(stageHost.querySelector('button[aria-label="Heading 2"]'))
        assert.equal(
          stageHost.querySelector('button[aria-label="Heading 2"]')?.getAttribute('aria-pressed'),
          'true',
          'clicking Heading 2 button updates active heading state',
        )

        await actType(queryTitleInput(stageHost), 'Refined Architecture Idea')
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)

        await actKey(pm, 's', { ctrlKey: true })
        await settle()

        const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
        assert.equal(saveCalls.length, 1)
        const savedContent = String(saveCalls[0]!.input['content'] ?? '')
        assert.equal(savedContent.startsWith('---'), false, 'save must stay 100% pure standard Markdown')
        assert.ok(savedContent.includes('**Separate mechanism from policy cleanly.'))
        assert.ok(savedContent.includes('Original spoken ramble verbatim.**'))

        const renameCalls = harness.logs.actions.filter((a) => a.actionId === 'rename')
        assert.equal(renameCalls.length, 1)
        assert.deepEqual(renameCalls[0]!.input, {
          path: 'inbox/2026-04/20260412-1030-idea.md',
          title: 'Refined Architecture Idea',
        })
        assert.equal(getParams()['path'], 'inbox/2026-04/Refined Architecture Idea.md')
        assert.ok(
          (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'),
          'Mod+S saves immediately while remaining in edit mode',
        )
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'Mod+S must stay in edit mode')
      },
    )
  })

  test('Title rename validation & conflict: illegal filename chars show inline alert without RPC, duplicate 409 shows conflict error and preserves draft', async () => {
    const mem = createNotesMemoryActions({
      onRename: () => {
        throw Object.assign(new Error('already_exists'), { code: 'already_exists', status: 409 })
      },
    })
    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, harness }) => {
        await enterEdit(stageHost)
        const titleInput = queryTitleInput(stageHost)

        await actType(titleInput, 'Bad/Title')
        assert.equal(titleInput.getAttribute('aria-invalid'), 'true')
        assert.ok((stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('Title cannot contain'))
        await act(async () => titleInput.dispatchEvent(new FocusEvent('blur', { bubbles: true })))
        await flushMacrotask()
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)

        await actType(titleInput, 'linked')
        await actKey(titleInput, 'Enter')
        await settle()
        assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 1)
        assert.ok((stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists'))
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
      },
    )
  })

  test('Pure standard Markdown plain notes: body-only edits stay 100% YAML-free and editing the reading title renames file via notes.rename', async () => {
    const plainContent = 'Just a raw plain note without frontmatter or H1.'
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-saved-no-fm' })
    mem.noteStore['topics/plain.md'] = makeNoteFixture('topics/plain.md', 'plain', plainContent, {
      sha256: 'sha-plain-1',
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/plain.md' },
      async ({ stageHost, getParams, harness }) => {
        await enterEdit(stageHost)
        const plainTitleInput = queryTitleInput(stageHost)
        assert.ok(plainTitleInput !== null && plainTitleInput.value === 'plain')

        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        await clickAndSettle(buttonByText(stageHost, 'Done'))
        const savedPlain = String(harness.logs.actions.find((a) => a.actionId === 'save')!.input['content'] ?? '')
        assert.equal(savedPlain.startsWith('---'), false, 'body-only edit must NOT inject YAML frontmatter')

        const docTitleEl = stageHost.querySelector('h1.notes-doc-title') as HTMLElement | null
        assert.ok(docTitleEl !== null)
        await act(async () => docTitleEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
        await flushAct(2)
        assert.ok(queryTitleInput(stageHost) === null, 'double-clicking reading title must NOT enter edit mode')
        assert.ok(stageHost.querySelector('h1.notes-doc-title') !== null)

        await enterEdit(stageHost)
        await waitForProseMirror(stageHost)
        const editablePlainTitle = queryTitleInput(stageHost)
        assert.ok(editablePlainTitle !== null && editablePlainTitle.value === 'plain', 'Edit button enters edit mode with the filename title')
        await actType(editablePlainTitle, 'Renamed Plain Note')
        await clickAndSettle(buttonByText(stageHost, 'Done'))

        const renameCalls = harness.logs.actions.filter((a) => a.actionId === 'rename')
        assert.equal(renameCalls.length, 1)
        assert.deepEqual(renameCalls[0]!.input, { path: 'topics/plain.md', title: 'Renamed Plain Note' })
        assert.equal(getParams()['path'], 'topics/Renamed Plain Note.md')
        assert.equal(mem.noteStore['topics/Renamed Plain Note.md']!.content.startsWith('---'), false)
      },
    )
  })

  test('WYSIWYG Mod+Click link navigation: plain click edits text without navigating, Mod+Click opens linked tab while keeping dirty draft alive in background tab', async () => {
    const mem = createNotesMemoryActions({
      onSave: () => {
        throw new Error('offline')
      },
    })
    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, getParams, harness }) => {
        const pm = await enterEdit(stageHost)
        const findLink = () => [...pm.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
        const linkInPm = findLink()
        assert.ok(linkInPm !== undefined)

        await actClick(linkInPm, {})
        assert.equal(getParams()['path'], 'topics/overview.md')

        await setWysiwygBody(stageHost, '# Vault Overview\n\nModified draft with [Linked Guide](./linked.md).')
        await actClick(findLink()!, { ctrlKey: true })
        await settle()
        assert.equal(getParams()['path'], 'topics/linked.md')
        assert.equal(harness.logs.paramUpdates.at(-1)?.push, true)
        assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)

        await actClick(findTabTrigger(stageHost, 'Vault Overview'))
        await flushAct(1)
        assert.equal(findTabItem(stageHost, 'Vault Overview').classList.contains('is-dirty'), true)
        assert.ok(stageHost.querySelector('.notes-autosave-status') !== null)
      },
    )
  })

  test('WYSIWYG graceful fallback: loader failure displays warning Callout and falls back to working Source Textarea', async () => {
    const failingLoader: MarkdownEditorLoader = {
      load: async () => {
        throw new Error('Milkdown chunk load failed')
      },
      reset: () => {},
    }
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-fallback' })
    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, metaRev: 1, editorLoader: failingLoader, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, harness }) => {
        await clickAndSettle(buttonByText(stageHost, 'Edit'))
        assert.ok((stageHost.textContent ?? '').includes('Switched to Source mode'))
        assert.ok((stageHost.textContent ?? '').includes('Milkdown chunk load failed'))

        const fallbackTextarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
        assert.ok(fallbackTextarea !== null && fallbackTextarea.value.includes('Vault Overview'))

        await actType(fallbackTextarea, '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
        await actKey(fallbackTextarea, 's', { ctrlKey: true })
        await settle()

        const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
        assert.equal(saveCalls.length, 1)
        assert.ok(String(saveCalls[0]!.input['content']).includes('# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.'))
      },
    )
  })

  test('Real Headless Milkdown createMarkdownWysiwygEditor in happy-dom: image NodeView renders resolved blob URL while keeping pure relative Markdown src, insertImage/insertLink work, and survives StrictMode abort race', async () => {
    const runtimeMod = await preloadMarkdownEditorRuntime()
    const container = document.createElement('div')
    document.body.appendChild(container)
    let disposedImages = 0
    try {
      const userChanges1: string[] = []
      const userChanges2: string[] = []
      const selectionStates2: MarkdownEditorActiveState[] = []
      const abort1 = new AbortController()
      const abort2 = new AbortController()

      const p1 = runtimeMod.createMarkdownWysiwygEditor({
        container,
        initialMarkdown: '# First Aborted\n\nStale body.',
        signal: abort1.signal,
        onUserMarkdownChange: (md) => userChanges1.push(md),
      })
      abort1.abort()

      const resolvedMap: Record<string, string> = {
        '../../assets/2026-12/arch.png': 'blob:milkdown-resolved-arch',
        '../../assets/2026-12/new.png': 'blob:milkdown-resolved-new',
      }
      const p2 = runtimeMod.createMarkdownWysiwygEditor({
        container,
        initialMarkdown: '# Vault Overview\n\n![Arch](../../assets/2026-12/arch.png)',
        signal: abort2.signal,
        onUserMarkdownChange: (md) => userChanges2.push(md),
        onSelectionChange: (st) => selectionStates2.push(st),
        resolveImageSrc: async (src) =>
          resolvedMap[src]
            ? { url: resolvedMap[src], mime: 'image/png', dispose: () => void (disposedImages += 1) }
            : null,
      })

      const [inst1, inst2] = await Promise.all([p1, p2])
      try {
        await flushMacrotask()
        assert.equal(container.querySelectorAll('.helmx-md-mount').length, 1)
        const pm = container.querySelector('.ProseMirror') as HTMLElement | null
        assert.ok(pm !== null)
        assert.equal(userChanges1.length, 0)
        assert.equal(userChanges2.length, 0, 'hydration with resolved image NodeView must NOT mark doc dirty')
        assert.ok(selectionStates2.length >= 1)

        const domImg = pm.querySelector('img.helmx-md-image') as HTMLImageElement | null
        assert.ok(domImg !== null, 'image NodeView must render resolved <img>')
        assert.equal(domImg.getAttribute('src'), 'blob:milkdown-resolved-arch')
        assert.equal(domImg.getAttribute('data-raw-src'), '../../assets/2026-12/arch.png')
        assert.equal(inst2.getMarkdown().includes('blob:'), false)
        assert.ok(inst2.getMarkdown().includes('![Arch](../../assets/2026-12/arch.png)'))

        inst2.insertImage({ src: '../../assets/2026-12/new.png', alt: 'New Diagram' })
        inst2.insertLink({ href: '../../assets/2026-12/spec.pdf', text: 'spec.pdf' })
        await flushMacrotask()
        const finalMd = inst2.getMarkdown()
        assert.ok(finalMd.includes('![New Diagram](../../assets/2026-12/new.png)'))
        assert.ok(finalMd.includes('[spec.pdf](../../assets/2026-12/spec.pdf)'))
        assert.equal(finalMd.includes('blob:'), false)
      } finally {
        inst1.destroy()
        inst2.destroy()
      }

      assert.ok(disposedImages >= 1, 'destroying Milkdown must dispose image NodeView blob handles')
      assert.equal(container.querySelectorAll('.helmx-md-mount').length, 0)
    } finally {
      container.remove()
    }
  })

  test('StrictMode VaultAssetBlobCache regression: inline image previews resolve in both Reader and WYSIWYG after StrictMode disposeAll() replay and revoke all blob URLs on unmount', async () => {
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlSeq = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      const url = `blob:strict-asset-${++urlSeq}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => void revokedUrls.push(url)

    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const strictContent = '---\ntitle: "StrictMode Image Note"\n---\n\n![系统架构图](../../assets/2026-04/arch-demo.png)'
    const mem = createNotesMemoryActions()
    mem.noteStore[notePath] = {
      ...mem.noteStore[notePath]!,
      title: 'StrictMode Image Note',
      content: strictContent,
      ...noteLineMeta(strictContent),
    }

    try {
      await withNotesMounted(
        {
          locale: 'zh-CN',
          hostedSidebar: true,
          strictMode: true,
          metaRev: 1,
          onAction: mem.onAction,
          onFetchRoute: async (routePath, init) => {
            const method = (init?.method ?? 'GET').toUpperCase()
            if (method === 'GET' && routePath.startsWith('/assets?')) {
              const url = new URL(routePath, 'http://localhost')
              if (url.searchParams.get('path') === 'assets/2026-04/arch-demo.png') {
                return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                  status: 200,
                  headers: { 'content-type': 'image/png', 'content-disposition': 'inline; filename="arch-demo.png"' },
                })
              }
            }
            return new Response('{}', { status: 404 })
          },
        },
        { path: notePath },
        async ({ stageHost }) => {
          await settle()
          const readerImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement | null
          assert.ok(readerImg !== null, 'StrictMode reader must render resolved <img>')
          assert.match(readerImg.getAttribute('src') ?? '', /^blob:strict-asset-/)
          const activeBlobUrl = readerImg.getAttribute('src')!
          assert.equal(revokedUrls.includes(activeBlobUrl), false)

          await actClick(buttonByText(stageHost, '编辑'))
          await waitForProseMirror(stageHost)
          await settle()
          const wysiwygImg = stageHost.querySelector('img.helmx-md-image') as HTMLImageElement | null
          assert.ok(wysiwygImg !== null, 'StrictMode WYSIWYG must render resolved <img>')
          assert.equal(wysiwygImg.getAttribute('src'), activeBlobUrl)
        },
      )

      assert.ok(createdUrls.length >= 1)
      for (const url of createdUrls) {
        assert.ok(revokedUrls.includes(url), `expected blob URL ${url} to be revoked on unmount`)
      }
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })

  test('Ask AI shortcut: available in reading mode tabstrip & menu, passes structured fileRefs with special paths/titles, hides while editing, and preserves split=true', async () => {
    const specialPath = 'inbox/2026-12/架构 & 方案 (v1) 100%.md'
    const mem = createNotesMemoryActions()
    mem.noteStore[specialPath] = makeNoteFixture(specialPath, '架构 [v1]\n草稿', '# 架构 [v1] 草稿\n\nBody.', {
      size: 64,
      sha256: 'sha-special-1',
    })

    await withNotesMounted(
      { locale: 'en', isSplit: false, hostedSidebar: true, metaRev: 0, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, harness }) => {
        assert.equal(
          [...stageHost.querySelectorAll('.helmx-tab-strip-trailing button')].some((b) =>
            (b.textContent ?? '').includes('Ask AI'),
          ),
          false,
        )
        assert.ok(stageHost.querySelector('.notes-doc-menu-trigger') === null)

        await openDropdownMenu(queryTabMenuBtn(stageHost))
        await clickMenuItemByText(document.body, 'Ask AI')
        assert.deepEqual(harness.logs.standbyCalls, [
          {
            profileId: 'notes',
            options: {
              split: true,
              references: [
                {
                  provider: 'builtin:notes',
                  id: 'topics/overview.md',
                  label: 'Vault Overview',
                  hint: 'topics/overview.md',
                  icon: 'file-text',
                  target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
                },
              ],
            },
          },
        ])

        await enterEdit(stageHost)
        await openDropdownMenu(queryTabMenuBtn(stageHost))
        const editMenuItems = [...document.body.querySelectorAll('[role="menuitem"]')] as HTMLElement[]
        const editAskItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Ask AI'))
        const editReloadItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Reload from disk'))
        assert.ok(editAskItem !== undefined && editAskItem.getAttribute('aria-disabled') === 'true')
        assert.ok(editReloadItem !== undefined && editReloadItem.getAttribute('aria-disabled') !== 'true')
        await actKey(document.activeElement, 'Escape')
      },
    )

    await withNotesMounted(
      { locale: 'zh-CN', isSplit: true, hostedSidebar: false, onAction: mem.onAction },
      { path: specialPath },
      async ({ stageHost, harness }) => {
        await openDropdownMenu(queryTabMenuBtn(stageHost))
        await clickMenuItemByText(document.body, '问 AI')
        assert.deepEqual(harness.logs.standbyCalls, [
          {
            profileId: 'notes',
            options: {
              split: true,
              references: [
                {
                  provider: 'builtin:notes',
                  id: specialPath,
                  label: '架构 [v1] 草稿',
                  hint: specialPath,
                  icon: 'file-text',
                  target: `screen:builtin:notes/library?path=${encodeURIComponent(specialPath)}`,
                },
              ],
            },
          },
        ])
      },
    )
  })

  test('Single-key shortcuts (N/E/A) + focus hand-off (title Enter -> body) + shortcut tooltips', async () => {
    let createSeq = 0
    const mem = createNotesMemoryActions({
      onCreate: (input, store) => {
        createSeq += 1
        const folder = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
        const newPath = `${folder}/20261204-0953-untitled-${createSeq}.md`
        const content = '---\ntitle: ""\ncaptured_at: "2026-12-04T09:53:00+08:00"\n---\n\n'
        const created = makeNoteFixture(newPath, `20261204-0953-untitled-${createSeq}`, content, {
          modifiedAt: MODIFIED_OVERVIEW_MS + 5000,
          sha256: `sha-created-${createSeq}`,
        })
        store[newPath] = created
        return structuredClone(created)
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'topics/overview.md' },
      async ({ stageHost, harness }) => {
        const newNoteBtn = buttonByText(stageHost, 'New Note')
        const editBtn = buttonByText(stageHost, 'Edit')
        assert.equal(newNoteBtn.textContent?.trim(), 'New Note')
        assert.equal(editBtn.textContent?.trim(), 'Edit')
        assert.ok(newNoteBtn.title.includes('(N)'))
        assert.ok(editBtn.title.includes('(E)'))

        await act(async () => dispatchNotesCommand('ask-ai-note'))
        assert.equal(harness.logs.standbyCalls.length, 1)
        assert.deepEqual(harness.logs.standbyCalls[0], {
          profileId: 'notes',
          options: {
            split: true,
            references: [
              {
                provider: 'builtin:notes',
                id: 'topics/overview.md',
                label: 'Vault Overview',
                hint: 'topics/overview.md',
                icon: 'file-text',
                target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
              },
            ],
          },
        })

        const proseAnchor = Array.from(stageHost.querySelectorAll<HTMLAnchorElement>('.notes-reader-prose-host a')).find(
          (el) => el.textContent === 'Linked Guide',
        )
        assert.ok(proseAnchor !== undefined && proseAnchor.firstChild !== null)
        await act(async () => {
          const range = document.createRange()
          range.selectNodeContents(proseAnchor.firstChild!)
          const sel = window.getSelection()!
          sel.removeAllRanges()
          sel.addRange(range)
          document.dispatchEvent(new Event('selectionchange'))
        })
        assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') !== null)
        await act(async () => dispatchNotesCommand('ask-ai-note'))
        assert.equal(harness.logs.standbyCalls.length, 2)
        assert.deepEqual(harness.logs.standbyCalls[1], {
          profileId: 'notes',
          options: {
            split: true,
            references: [
              {
                provider: 'builtin:notes',
                id: 'topics/overview.md#L3',
                label: 'Vault Overview (L3)',
                hint: 'topics/overview.md#L3',
                icon: 'file-text',
                target: 'screen:builtin:notes/library?path=topics%2Foverview.md',
              },
            ],
          },
        })
        assert.ok(stageHost.querySelector('[data-helmx-selection-bar="true"]') === null)

        await act(async () => dispatchNotesCommand('edit-note'))
        const pm = await waitForProseMirror(stageHost)
        await waitForCondition(() => document.activeElement === pm)
        assert.ok(document.activeElement === pm)

        await act(async () => {
          pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
          pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
          pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true, cancelable: true }))
          dispatchNotesCommand('new-note')
          dispatchNotesCommand('ask-ai-note')
          dispatchNotesCommand('note-history')
        })
        assert.equal(createSeq, 0)
        assert.equal(harness.logs.standbyCalls.length, 2)
        assert.ok(document.querySelector('.notes-history-window, [data-notes-history-drawer="true"]') === null)

        const doneBtn = buttonByText(stageHost, 'Done')
        assert.equal(doneBtn.textContent?.trim(), 'Done')
        await clickAndSettle(doneBtn)

        // Reading-mode H opens version history panel
        await act(async () => dispatchNotesCommand('note-history'))
        await waitForCondition(() => document.querySelector('[role="complementary"], [role="dialog"]') !== null)
        await actKey(document.activeElement ?? document.body, 'Escape')
        await settle()

        await act(async () => dispatchNotesCommand('new-note'))
        await settle()
        assert.equal(createSeq, 1)
        const titleInput = queryTitleInput(stageHost)
        assert.ok(titleInput !== null)
        assert.ok(document.activeElement === titleInput)

        const newPm = await waitForProseMirror(stageHost)
        await actKey(titleInput, 'Enter')
        await waitForCondition(() => document.activeElement === newPm)
        assert.ok(document.activeElement === newPm)
      },
    )
  })

  test('Shortcut guardrails: ignores editable targets, modifier chords (Ctrl+A/E/N), overlays, and unfocused split panes', async () => {
    const mem = createNotesMemoryActions()
    try {
      await withNotesMounted(
        { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
        { path: 'topics/overview.md' },
        async ({ host, stageHost, sidebarSlot, harness }) => {
          for (const init of [
            { key: 'a', ctrlKey: true },
            { key: 'e', ctrlKey: true },
            { key: 'n', ctrlKey: true },
            { key: 'a', metaKey: true },
            { key: 'e', altKey: true },
            { key: 'N', shiftKey: true },
          ]) {
            await actKey(window, init.key, init)
          }
          assert.equal(harness.logs.standbyCalls.length, 0)
          assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
          assert.ok(stageHost.querySelector('h1.notes-doc-title') !== null)

          const searchInput = sidebarSlot!.querySelector('input') as HTMLInputElement
          searchInput.focus()
          for (const k of ['e', 'a', 'n']) await actKey(searchInput, k)
          assert.equal(harness.logs.standbyCalls.length, 0)
          assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
          searchInput.blur()

          await openDropdownMenu(queryTabMenuBtn(stageHost))
          await act(async () => dispatchNotesCommand('new-note'))
          assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
          await actKey(document.activeElement, 'Escape')
          await flushAct(1)

          const panesWrap = document.createElement('div')
          panesWrap.className = 'helmx-panes has-right'
          const primaryPane = document.createElement('div')
          primaryPane.setAttribute('data-helmx-panel', 'primary')
          const splitPane = document.createElement('div')
          splitPane.setAttribute('data-helmx-panel', 'split')
          splitPane.setAttribute('data-helmx-panel-focused', 'true')
          host.parentElement!.insertBefore(panesWrap, host)
          panesWrap.append(primaryPane, splitPane)
          primaryPane.appendChild(host)

          await act(async () => {
            dispatchNotesCommand('edit-note', 'primary')
            dispatchNotesCommand('ask-ai-note', 'primary')
            dispatchNotesCommand('new-note', 'primary')
          })
          assert.equal(harness.logs.standbyCalls.length, 0)
          assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)

          splitPane.removeAttribute('data-helmx-panel-focused')
          primaryPane.setAttribute('data-helmx-panel-focused', 'true')
          await act(async () => dispatchNotesCommand('edit-note', 'primary'))
          await waitForProseMirror(stageHost)
          assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
        },
      )
    } finally {
      for (const leftover of [...document.body.querySelectorAll('.helmx-panes')]) leftover.remove()
    }
  })

  test('Auto-save lifecycle: debounced save keeps Milkdown mounted, coalesces in-flight edits with fresh sha256, pauses on 409, and flushes on tab switch/close', async () => {
    const editorCounters = { mounts: 0, destroys: 0 }
    const richIdea = 'First body.\n\n---\n\n### 原始记录\n\nRaw ramble preserved.'
    let saveGate: ReturnType<typeof createDeferred<void>> | null = null
    let fail409 = false
    let saveSeq = 1
    const mem = createNotesMemoryActions({
      onSave: async (input, store) => {
        if (saveGate !== null) {
          const g = saveGate
          saveGate = null
          await g.promise
        }
        if (fail409) throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
        saveSeq += 1
        const p = String(input['path'] ?? '')
        const content = String(input['content'] ?? '')
        const sha = `sha-${saveSeq}`
        store[p] = { ...store[p]!, content, sha256: sha }
        return { path: p, content, sha256: sha, modifiedAt: MODIFIED_IDEA_MS + saveSeq * 1000, size: content.length }
      },
    })
    mem.noteStore['inbox/2026-04/20260412-1030-idea.md'] = {
      ...mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!,
      content: richIdea,
      ...noteLineMeta(richIdea),
      sha256: 'sha-1',
    }

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 25,
        metaRev: 1,
        editorLoader: createDomWysiwygLoader(editorCounters),
        onAction: mem.onAction,
      },
      { path: 'inbox/2026-04/20260412-1030-idea.md' },
      async ({ stageHost, getParams, harness }) => {
        const saves = () => harness.logs.actions.filter((a) => a.actionId === 'save')
        const pm = await enterEdit(stageHost)
        assert.equal(editorCounters.mounts, 1)
        assert.ok((pm.textContent ?? '').includes('Raw ramble preserved.'))

        const titleInput = queryTitleInput(stageHost)
        await setWysiwygBody(stageHost, 'Auto saved body v1')
        assert.equal(titleInput.disabled, false)
        await waitForCondition(() => saves().length === 1)
        await flushAct(1)
        assert.equal(editorCounters.mounts, 1)
        assert.equal(editorCounters.destroys, 0)
        assert.equal(titleInput.disabled, false)
        assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        await waitForCondition(() => saves().length === 2)
        await flushAct(1)
        assert.ok(pm.isConnected)
        await actClick(stageHost.querySelector('button[aria-label="Undo"]'))
        await waitForCondition(() => saves().length === 3)
        await flushAct(1)

        const coalesceGate = createDeferred<void>()
        saveGate = coalesceGate
        await setWysiwygBody(stageHost, 'Coalesce V1')
        await waitForCondition(() => saves().length === 4)
        assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saving'))

        await setWysiwygBody(stageHost, 'Coalesce V2')
        await act(async () => coalesceGate.resolve())
        await waitForCondition(() => saves().length === 5)
        await flushAct(1)
        assert.equal(saves()[3]!.input['expectedSha256'], 'sha-4')
        assert.equal(saves()[4]!.input['expectedSha256'], 'sha-5')
        assert.ok(String(saves()[4]!.input['content']).includes('Coalesce V2'))

        await setWysiwygBody(stageHost, 'Flushed On Switch clean body')
        const listToggleBtn = stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement
        assert.ok(listToggleBtn !== null)
        await actClick(listToggleBtn)
        await waitForCondition(() => saves().length === 6)
        assert.ok(String(saves()[5]!.input['content']).includes('Flushed On Switch'))

        await actClick(findTabTrigger(stageHost, 'Quick Architecture Idea'))
        await flushAct(1)

        fail409 = true
        await setWysiwygBody(stageHost, 'Conflict body')
        await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
        await flushMacrotask(60)
        assert.equal(saves().length, 7, '409 conflict must pause auto-save')

        await actClick(findTabItem(stageHost, 'Quick Architecture Idea').querySelector('.helmx-tab-strip-close'))
        await flushAct(1)
        assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))
        await actClick(buttonByText(stageHost, 'Discard changes'))
        await flushAct(1)
        assert.equal(getParams()['path'], undefined)

        fail409 = false
        const overviewCard = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
          (el.textContent ?? '').includes('Vault Overview'),
        ) as HTMLButtonElement
        await clickAndSettle(overviewCard)
        await enterEdit(stageHost)
        await setWysiwygBody(stageHost, 'Auto flush before close!')
        await actClick(findTabItem(stageHost, 'Vault Overview').querySelector('.helmx-tab-strip-close'))
        await waitForCondition(() => getParams()['path'] === undefined)
        assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false)
        assert.equal(saves().length, 8)
        assert.ok(String(saves()[7]!.input['content']).includes('Auto flush before close!'))
      },
    )
  })

  test('Ctrl+Enter / Cmd+Enter saves and returns to reading mode across WYSIWYG, Source, and Title (waits for in-flight save, stays in edit on error)', async () => {
    let holdSave: ReturnType<typeof createDeferred<void>> | null = null
    let failSave = false
    let saveCount = 0
    const mem = createNotesMemoryActions({
      onSave: async (input, store) => {
        if (holdSave !== null) {
          const g = holdSave
          holdSave = null
          await g.promise
        }
        if (failSave) throw new Error('save rejected')
        saveCount += 1
        const p = String(input['path'] ?? '')
        const content = String(input['content'] ?? '')
        store[p] = { ...store[p]!, content, ...noteLineMeta(content), sha256: `sha-enter-${saveCount}` }
        return {
          path: p,
          content,
          sha256: `sha-enter-${saveCount}`,
          modifiedAt: MODIFIED_IDEA_MS + saveCount * 1000,
          size: content.length,
        }
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: 'inbox/2026-04/20260412-1030-idea.md' },
      async ({ stageHost }) => {
        const pm = await enterEdit(stageHost)
        await actClick(stageHost.querySelector('button[aria-label="Bold"]'))
        await actKey(pm, 'Enter', { ctrlKey: true })
        await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
        assert.equal(saveCount, 1)

        const pm2 = await enterEdit(stageHost)
        const inFlightGate = createDeferred<void>()
        holdSave = inFlightGate
        await setWysiwygBody(stageHost, 'Inflight Step 1')
        await actKey(pm2, 's', { ctrlKey: true })
        await setWysiwygBody(stageHost, 'Inflight Step 2')
        await actKey(pm2, 'Enter', { metaKey: true })
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)

        await act(async () => inFlightGate.resolve())
        await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
        assert.equal(saveCount, 3)
        assert.ok(mem.noteStore['inbox/2026-04/20260412-1030-idea.md']!.content.includes('Inflight Step 2'))

        await enterEdit(stageHost)
        const titleInput = queryTitleInput(stageHost)
        failSave = true
        await setWysiwygBody(stageHost, 'Body failure check')
        await actKey(titleInput, 'Enter', { ctrlKey: true })
        await settle()
        assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
        assert.ok((stageHost.textContent ?? '').includes('save rejected'))

        failSave = false
        await actKey(titleInput, 'Enter', { ctrlKey: true })
        await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
        assert.equal(saveCount, 4)
      },
    )
  })

  test('Esc layered exit-edit: inner overlays ([[ completer, link popover) close first, then AI rewrite card, then save & exit (stays on error, IME-safe, stops window propagation)', async () => {
    let failSave = false
    let saveCount = 0
    const mem = createNotesMemoryActions({
      onAction: (actionId) => {
        if (actionId === 'search') {
          return {
            hits: [
              {
                vault: 'default',
                path: 'topics/overview.md',
                title: 'Vault Overview',
                tags: [],
                excerpt: '',
                snippet: '',
                modifiedAt: MODIFIED_IDEA_MS,
                score: 10,
              },
            ],
          }
        }
        return undefined
      },
      onSave: (input, store) => {
        if (failSave) throw new Error('esc save rejected')
        saveCount += 1
        const p = String(input['path'] ?? '')
        const content = String(input['content'] ?? '')
        store[p] = { ...store[p]!, content, ...noteLineMeta(content), sha256: `sha-esc-${saveCount}` }
        return {
          path: p,
          content,
          sha256: `sha-esc-${saveCount}`,
          modifiedAt: MODIFIED_IDEA_MS + saveCount * 1000,
          size: content.length,
        }
      },
    })

    let windowEscCount = 0
    const onWindowEsc = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) windowEscCount += 1
    }
    window.addEventListener('keydown', onWindowEsc)
    try {
      await withNotesMounted(
        { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
        { path: 'inbox/2026-04/20260412-1030-idea.md' },
        async ({ stageHost }) => {
          const pm = await enterEdit(stageHost)
          assert.ok((buttonByText(stageHost, 'Done').getAttribute('title') ?? '').includes('Esc /'))

          await clickAndSettle(stageHost.querySelector('button[aria-label="Link"]'))
          const applyLinkBtn = stageHost.querySelector('.helmx-md-link-popover button') as HTMLButtonElement | null
          assert.ok(applyLinkBtn !== null)
          await actKey(applyLinkBtn, 'Escape')
          await settle()
          assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)
          if (stageHost.querySelector('.helmx-md-link-popover') !== null) {
            await actKey(stageHost.querySelector('.helmx-md-link-popover input'), 'Escape')
            await flushAct(1)
          }

          await setWysiwygBody(stageHost, 'See [[over')
          await waitForCondition(() => stageHost.querySelector('[data-notes-link-completer="true"]') !== null)
          await actKey(pm, 'Escape')
          await settle()
          assert.ok(stageHost.querySelector('[data-notes-link-completer="true"]') === null)
          assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)

          await setWysiwygBody(stageHost, 'Rewrite target sentence.')
          // Mod+Shift+R with collapsed selection still prevents browser hard reload without opening rewrite card
          window.getSelection()?.removeAllRanges()
          const collapsedRewriteEv = new KeyboardEvent('keydown', {
            key: 'R',
            code: 'KeyR',
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          })
          await act(async () => {
            pm.dispatchEvent(collapsedRewriteEv)
          })
          assert.equal(collapsedRewriteEv.defaultPrevented, true)
          assert.ok(stageHost.querySelector('[data-notes-rewrite-card="true"]') === null)

          const textNode = pm.querySelector('p')!.firstChild!
          const range = document.createRange()
          range.setStart(textNode, 0)
          range.setEnd(textNode, (textNode.textContent ?? '').length)
          const sel = window.getSelection()!
          sel.removeAllRanges()
          sel.addRange(range)
          await actKey(pm, 'R', { ctrlKey: true, shiftKey: true })
          await waitForCondition(() => stageHost.querySelector('[data-notes-rewrite-card="true"]') !== null)
          const presetBtn = stageHost.querySelector('[data-notes-rewrite-card="true"] .notes-rewrite-presets button')
          assert.ok(presetBtn !== null)
          await actKey(presetBtn, 'Escape')
          await settle()
          assert.ok(stageHost.querySelector('[data-notes-rewrite-card="true"]') === null)
          assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)

          await actKey(pm, 'Escape', { isComposing: true })
          await settle()
          assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)

          failSave = true
          await actKey(pm, 'Escape')
          await settle()
          assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)
          assert.ok((stageHost.textContent ?? '').includes('esc save rejected'))

          failSave = false
          windowEscCount = 0
          await actKey(pm, 'Escape')
          await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
          assert.equal(saveCount, 1)
          assert.equal(windowEscCount, 0)

          await enterEdit(stageHost)
          await actKey(queryTitleInput(stageHost), 'Escape')
          await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)

          const pm2 = await enterEdit(stageHost)
          await actKey(pm2, 'Escape')
          await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
          assert.equal(windowEscCount, 0)
        },
      )
    } finally {
      window.removeEventListener('keydown', onWindowEsc)
    }
  })

  test('Editing UX upgrades: direct Markdown paste rendering in WYSIWYG, filename title rename, and single Copy full note action', async () => {
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-plain-ux' })
    mem.noteStore['topics/plain-ux.md'] = makeNoteFixture('topics/plain-ux.md', 'plain-ux', 'Initial paragraph.', {
      sha256: 'sha-plain-ux-1',
    })
    const realLoader: MarkdownEditorLoader = { load: () => preloadMarkdownEditorRuntime(), reset: () => {} }

    await withNotesMounted(
      {
        locale: 'en',
        hostedSidebar: true,
        autoSaveDelayMs: 60_000,
        metaRev: 1,
        editorLoader: realLoader,
        onAction: mem.onAction,
      },
      { path: 'topics/plain-ux.md' },
      async ({ stageHost, harness }) => {
        const pm = await enterEdit(stageHost)
        const titleInput = queryTitleInput(stageHost)
        assert.ok(titleInput !== null && titleInput.value === 'plain-ux')
        await actType(titleInput, 'Structured Notes UX')

        const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(pasteEvent, 'clipboardData', {
          value: {
            files: [],
            items: [],
            getData: (type: string) => (type === 'text/plain' ? '## Pasted Section\n\n- **Direct** render' : ''),
          },
        })
        await act(async () => {
          pm.dispatchEvent(pasteEvent)
          await Promise.resolve()
        })
        assert.ok(pm.querySelector('h2')?.textContent?.includes('Pasted Section'))
        assert.ok(pm.querySelector('strong')?.textContent === 'Direct')

        await clickAndSettle(buttonByText(stageHost, 'Done'))
        const saved = String(harness.logs.actions.find((a) => a.actionId === 'save')?.input['content'] ?? '')
        assert.equal(saved.startsWith('---'), false)
        assert.ok(saved.includes('## Pasted Section') && saved.includes('**Direct**'))
        assert.deepEqual(harness.logs.actions.find((a) => a.actionId === 'rename')?.input, {
          path: 'topics/plain-ux.md',
          title: 'Structured Notes UX',
        })

        const copied: string[] = []
        const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text: string) => void copied.push(text) },
        })
        try {
          await openDropdownMenu(queryTabMenuBtn(stageHost))
          const menuLabels = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
          assert.equal(menuLabels.some((l) => l.includes('Copy raw source')), false)
          await clickMenuItemByText(document.body, 'Copy full note')
          await settle()
          assert.equal(copied.length, 1)
          assert.ok(copied[0]!.startsWith('# Structured Notes UX\n\n') && copied[0]!.includes('## Pasted Section'))
        } finally {
          if (origClipboardDesc !== undefined) Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
          else delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }
      },
    )
  })

  test('Edit-mode live sync: self-save followed by immediate AI edit, IME deferral, TOCTOU dirty conflict with safe reload/overwrite exits, and background 404 preservation', async () => {
    let metaRev = 1
    const notePath = 'topics/overview.md'
    let holdRead: ReturnType<typeof createDeferred<void>> | null = null
    let failRead404 = false
    let saveSeq = 1
    const mem = createNotesMemoryActions({
      onAction: async (actionId, input, store) => {
        if (actionId !== 'read') return undefined
        if (holdRead !== null) {
          const g = holdRead
          holdRead = null
          await g.promise
        }
        if (failRead404) throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 })
        return structuredClone(store[String(input['path'] ?? '')])
      },
      onSave: (input, store) => {
        const p = String(input['path'] ?? '')
        const current = store[p]!
        if (input['expectedSha256'] !== undefined && input['expectedSha256'] !== current.sha256) {
          throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
        }
        saveSeq += 1
        const content = String(input['content'] ?? '')
        const nextSha = `sha-save-${saveSeq}`
        store[p] = {
          ...current,
          content,
          ...noteLineMeta(content),
          sha256: nextSha,
          modifiedAt: MODIFIED_OVERVIEW_MS + saveSeq * 1000,
          size: content.length,
        }
        metaRev += 1
        setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
        return { path: p, content, sha256: nextSha, modifiedAt: store[p]!.modifiedAt, size: content.length }
      },
    })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev, onAction: mem.onAction },
      { path: notePath },
      async ({ stageHost, rerender, harness }) => {
        const bumpExternalNote = async (content: string, sha256: string): Promise<void> => {
          mem.noteStore[notePath] = {
            ...mem.noteStore[notePath]!,
            content,
            ...noteLineMeta(content),
            sha256,
            modifiedAt: Date.now(),
            size: content.length,
          }
          metaRev += 1
          setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
          await rerender()
        }

        const pm = await enterEdit(stageHost)
        await setWysiwygBody(stageHost, 'Local saved paragraph')
        await actKey(pm, 's', { ctrlKey: true })
        await rerender()
        await settle()
        assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

        await bumpExternalNote('Local saved paragraph\n\nAppended immediately by AI.', 'sha-ai-1')
        await waitForCondition(() => getWysiwygBody(stageHost).includes('Appended immediately by AI.'))
        assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

        await act(async () => pm.dispatchEvent(new Event('compositionstart', { bubbles: true })))
        await bumpExternalNote('Updated during cancelled IME', 'sha-ai-ime-cancel')
        await settle()
        assert.equal(getWysiwygBody(stageHost).includes('Updated during cancelled IME'), false)
        await act(async () => pm.dispatchEvent(new Event('compositionend', { bubbles: true })))
        await waitForCondition(() => getWysiwygBody(stageHost).includes('Updated during cancelled IME'))

        await act(async () => pm.dispatchEvent(new Event('compositionstart', { bubbles: true })))
        await bumpExternalNote('Updated during committed IME', 'sha-ai-ime-commit')
        await settle()
        await setWysiwygBody(stageHost, '中文已上屏草稿')
        await act(async () => pm.dispatchEvent(new Event('compositionend', { bubbles: true })))
        await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
        assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿')

        await actClick(buttonByText(stageHost, 'Reload latest'))
        assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))
        await actClick(buttonByText(stageHost, 'Keep editing'))
        assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿')

        await actClick(buttonByText(stageHost, 'Overwrite with my changes'))
        await waitForCondition(() => !(stageHost.textContent ?? '').includes('Modified on disk'))
        const overwriteCall = harness.logs.actions.filter((a) => a.actionId === 'save').at(-1)
        assert.equal(overwriteCall?.input['expectedSha256'], 'sha-ai-ime-commit')
        assert.equal(mem.noteStore[notePath]!.content, '中文已上屏草稿')

        const readGate = createDeferred<void>()
        holdRead = readGate
        await bumpExternalNote('Remote edit racing with user typing', 'sha-race-remote')
        await setWysiwygBody(stageHost, 'User started typing mid-read')
        await act(async () => readGate.resolve())
        await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
        assert.equal(getWysiwygBody(stageHost), 'User started typing mid-read')

        await actClick(buttonByText(stageHost, 'Reload latest'))
        const confirmButtons = [...stageHost.querySelectorAll('button')].filter(
          (b) => (b.textContent ?? '').trim() === 'Reload latest',
        )
        await actClick(confirmButtons.at(-1))
        await waitForCondition(() => getWysiwygBody(stageHost).includes('Remote edit racing with user typing'))
        assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

        await setWysiwygBody(stageHost, 'Draft preserved despite external 404')
        failRead404 = true
        metaRev += 1
        setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
        await rerender()
        await settle()
        assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null)
        assert.equal(getWysiwygBody(stageHost), 'Draft preserved despite external 404')
      },
    )
  })

  test('Reading <-> Editing viewport anchor preserves block position with sticky toolbar compensation and loading minHeight guard', async () => {
    const anchorMod = (await importBuiltinClientModule('builtin:notes', 'viewport-anchor.ts')) as {
      captureNoteViewportSnapshot: (scroller: HTMLElement | null, sourceMode: 'read' | 'edit') => {
        sourceMode: 'read' | 'edit'
        scrollTop: number
        scrollRatio: number
        contentHeight: number
        block: {
          tag: string
          textKey: string
          occurrence: number
          blockIndex: number
          totalBlocks: number
          offsetFromVisibleTop: number
        } | null
      } | null
      restoreNoteViewportSnapshot: (
        scroller: HTMLElement | null,
        targetMode: 'read' | 'edit',
        snapshot: unknown,
      ) => { matchedBlockEl: HTMLElement | null; toolbarHeight: number; appliedScrollTop: number }
      computeEditorFocusTarget: (
        restoreResult: unknown,
        snapshot: unknown,
      ) => { point: { clientX: number; clientY: number }; avoidCodeBlockPreview: boolean } | null
    }

    const mkEl = (tag: string, text?: string, cls?: string): HTMLElement => {
      const el = document.createElement(tag)
      if (cls) el.className = cls
      if (text !== undefined) el.textContent = text
      return el
    }

    const scroller = mkEl('div')
    Object.defineProperties(scroller, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 2400 },
    })
    scroller.scrollTop = 900
    mockRect(scroller, 100, 600, 0, 720)

    const readHost = mkEl('div', undefined, 'notes-reader-prose-host')
    const readFrontmatterCard = mkEl('section', undefined, 'md-frontmatter-card')
    const readFrontmatterPre = mkEl('pre', 'owner: alice\ntier: fast', 'md-frontmatter-block')
    readFrontmatterCard.appendChild(readFrontmatterPre)
    const readP1 = mkEl('p', 'Repeated section')
    const readList = mkEl('ul')
    const readTightLi = mkEl('li', 'Tight list item in reading view')
    readList.appendChild(readTightLi)
    const readP2 = mkEl('p', 'Repeated section')
    readHost.append(readFrontmatterCard, readP1, readList, readP2)
    scroller.appendChild(readHost)

    mockRect(readFrontmatterPre, 105, 36)
    mockRect(readP1, -300, 40)
    mockRect(readTightLi, 110, 32)
    mockRect(readP2, 320, 60)

    const readViewportSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'read')
    assert.ok(readViewportSnap !== null)
    assert.equal(readViewportSnap.block?.tag, 'text')
    assert.equal(readViewportSnap.block?.textKey, 'Tight list item in reading view')
    assert.equal(readViewportSnap.block?.blockIndex, 1)
    assert.equal(readViewportSnap.block?.totalBlocks, 3)
    assert.equal(readViewportSnap.block?.offsetFromVisibleTop, 10)

    scroller.replaceChildren()
    const toolbar = mkEl('div', undefined, 'helmx-md-toolbar')
    mockRect(toolbar, 100, 40, 0, 720)
    const pmHost = mkEl('div', undefined, 'helmx-md-prosemirror')
    const editP1 = mkEl('p', 'Repeated section')
    const editList = mkEl('ul')
    const editLi = mkEl('li')
    const editLiP = mkEl('p', 'Tight list item in reading view')
    editLi.appendChild(editLiP)
    editList.appendChild(editLi)
    const editP2 = mkEl('p', 'Repeated section')
    pmHost.append(editP1, editList, editP2)
    scroller.append(toolbar, pmHost)

    scroller.scrollTop = 0
    const syncEditRects = (): void => {
      mockRect(editP1, 100 + 700 - scroller.scrollTop, 40)
      mockRect(editLiP, 100 + 1150 - scroller.scrollTop, 32)
      mockRect(editP2, 100 + 1360 - scroller.scrollTop, 60)
    }
    syncEditRects()

    const editRestored = anchorMod.restoreNoteViewportSnapshot(scroller, 'edit', readViewportSnap)
    assert.ok(editRestored.matchedBlockEl === editLiP)
    assert.equal(editRestored.appliedScrollTop, 1100)
    syncEditRects()
    const viewportFocusTarget = anchorMod.computeEditorFocusTarget(editRestored, readViewportSnap)
    assert.ok(viewportFocusTarget !== null)
    assert.equal(viewportFocusTarget.avoidCodeBlockPreview, true)
    assert.ok(viewportFocusTarget.point.clientY >= 100 + 40 + 12)

    assert.ok(anchorMod.captureNoteViewportSnapshot(scroller, 'edit') !== null)

    scroller.scrollTop = 1100
    syncEditRects()
    const editExitSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'edit')
    assert.ok(editExitSnap !== null)
    assert.equal(editExitSnap.block?.textKey, 'Tight list item in reading view')
    assert.equal(editExitSnap.block?.offsetFromVisibleTop, 10)

    scroller.replaceChildren(readHost)
    scroller.scrollTop = 0
    mockRect(readTightLi, 100 + 910, 32)
    const backToRead = anchorMod.restoreNoteViewportSnapshot(scroller, 'read', editExitSnap)
    assert.ok(backToRead.matchedBlockEl === readTightLi)
    assert.equal(backToRead.appliedScrollTop, 900)

    const focusCalls: Array<
      | { kind: 'focus'; pos?: 'start' | 'end' }
      | { kind: 'focusAtPoint'; clientX: number; clientY: number; avoidCodeBlockPreview?: boolean }
    > = []
    const baseLoader = createDomWysiwygLoader({ mounts: 0, destroys: 0, focusCalls })
    let editorGate: ReturnType<typeof createDeferred<void>> | null = null
    const gatedLoader: MarkdownEditorLoader = {
      reset: () => baseLoader.reset(),
      load: async () => {
        if (editorGate !== null) {
          const gate = editorGate
          editorGate = null
          await gate.promise
        }
        return baseLoader.load()
      },
    }

    const longBody = Array.from(
      { length: 18 },
      (_, i) => `Section ${i + 1} paragraph content for long reading.`,
    ).join('\n\n')
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-long' })
    mem.noteStore[notePath] = {
      ...mem.noteStore[notePath]!,
      content: longBody,
      ...noteLineMeta(longBody),
      sha256: 'sha-long-1',
    }

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, metaRev: 1, editorLoader: gatedLoader, onAction: mem.onAction },
      { path: notePath },
      async ({ stageHost }) => {
        const readerBody = stageHost.querySelector('.notes-reader-body') as HTMLDivElement
        const paper = stageHost.querySelector('.notes-reader-paper') as HTMLDivElement
        assert.ok(readerBody !== null && paper !== null)
        Object.defineProperties(readerBody, {
          clientHeight: { configurable: true, value: 500 },
          scrollHeight: { configurable: true, value: 2500 },
        })
        mockRect(readerBody, 40, 500, 0, 760)

        readerBody.scrollTop = 1000
        const loadGate = createDeferred<void>()
        editorGate = loadGate
        await actClick(buttonByText(stageHost, 'Edit'))
        assert.equal(paper.style.minHeight, '2500px')
        assert.equal(readerBody.scrollTop, 1000)

        await act(async () => loadGate.resolve())
        await waitForProseMirror(stageHost)
        assert.equal(paper.style.minHeight, '')
        assert.equal(readerBody.scrollTop, 1000)
        assert.equal(focusCalls.length, 1)
        assert.equal(focusCalls[0]!.kind, 'focusAtPoint')
        if (focusCalls[0]!.kind === 'focusAtPoint') assert.equal(focusCalls[0]!.avoidCodeBlockPreview, true)

        readerBody.scrollTop = 1200
        await actClick(buttonByText(stageHost, 'Done'))
        await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
        assert.equal(readerBody.scrollTop, 1200)

        focusCalls.length = 0
        readerBody.scrollTop = 0
        await enterEdit(stageHost)
        assert.deepEqual(focusCalls, [{ kind: 'focus', pos: 'start' }])

        await actClick(buttonByText(stageHost, 'Done'))
        await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)

        focusCalls.length = 0
        readerBody.scrollTop = 600
        const mdBody = stageHost.querySelector('.notes-reader-prose-host .notes-markdown-body') as HTMLElement
        const targetPara = mkEl('p', 'Section 6 paragraph content for long reading.')
        mdBody.appendChild(targetPara)
        await act(async () => {
          targetPara.dispatchEvent(new Event('pointerdown', { bubbles: true }))
          targetPara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 210, clientY: 240 }))
        })
        await flushAct(2)
        assert.equal(focusCalls.length, 0)
        assert.ok(stageHost.querySelector('.notes-reader-prose-host') !== null, 'double-clicking prose must NOT enter edit mode')

        const docTitle = stageHost.querySelector('h1.notes-doc-title')!
        assert.ok(docTitle !== null)
        await act(async () => docTitle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
        await flushAct(2)
        assert.ok(document.activeElement !== queryTitleInput(stageHost))
        assert.ok(queryTitleInput(stageHost) === null, 'double-clicking reading title must NOT enter edit mode')
        assert.equal(focusCalls.length, 0)
      },
    )
  })

  test('Empty note shows localized / slash-command placeholder hint and typing / opens a single slash menu', async () => {
    const emptyPath = 'inbox/2026-04/empty.md'
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-empty' })
    mem.noteStore[emptyPath] = makeNoteFixture(emptyPath, 'empty', '', { sha256: 'sha-empty-1' })

    await withNotesMounted(
      { locale: 'zh-CN', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: emptyPath },
      async ({ stageHost }) => {
        await clickAndSettle(buttonByText(stageHost, '编辑'))
        const pm = await waitForProseMirror(stageHost)
        assert.equal(pm.getAttribute('data-empty'), 'true')
        const placeholder = pm.getAttribute('data-placeholder') ?? ''
        assert.ok(placeholder.includes('/'), `expected empty-note placeholder to guide "/", got: ${placeholder}`)
        assert.equal(EMOJI_RE.test(placeholder), false)

        await setWysiwygBody(stageHost, '/')
        await waitForCondition(() => stageHost.querySelector('[data-md-slash-menu="true"]') !== null)
        assert.equal(pm.getAttribute('data-empty'), null)
        assert.equal(
          stageHost.querySelectorAll('[data-md-slash-menu="true"]').length,
          1,
          'typing / in note body must open exactly one slash menu popover',
        )
      },
    )
  })

  test('Notes edit mode exposes Find & replace inside the ... dropdown menu (not formatting toolbar), expands replace, and closes on first Escape', async () => {
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const mem = createNotesMemoryActions({ shaPrefix: 'sha-find-esc' })

    await withNotesMounted(
      { locale: 'en', hostedSidebar: true, autoSaveDelayMs: 60_000, metaRev: 1, onAction: mem.onAction },
      { path: notePath },
      async ({ stageHost }) => {
        await enterEdit(stageHost)
        assert.ok(
          stageHost.querySelector('.helmx-md-toolbar button[aria-label="Find & replace"]') === null,
          'Notes formatting toolbar must NOT contain a Find & replace button',
        )

        await openDropdownMenu(queryTabMenuBtn(stageHost))
        await clickMenuItemByText(document.body, 'Find & replace')
        await waitForCondition(() => stageHost.querySelector('[data-md-find-bar="true"]') !== null)

        // Menu entry opens both Find and Replace inputs immediately
        const findInput = stageHost.querySelector<HTMLInputElement>('input[aria-label="Find text"]')!
        const replaceInput = stageHost.querySelector<HTMLInputElement>('input[aria-label="Replacement text"]')!
        assert.ok(findInput !== null && replaceInput !== null)

        // First Escape inside Find bar closes Find bar while staying in edit mode
        await actKey(findInput, 'Escape')
        await waitForCondition(() => stageHost.querySelector('[data-md-find-bar="true"]') === null)
        assert.ok(queryTitleInput(stageHost) !== null, 'closing Find bar with Esc must stay in edit mode')

        // Second Escape inside editor exits edit mode cleanly back to reading view
        const pm = stageHost.querySelector<HTMLElement>('.helmx-md-prosemirror')!
        await actKey(pm, 'Escape')
        await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      },
    )
  })
})
