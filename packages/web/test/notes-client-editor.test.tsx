/**
 * `builtin:notes` client DOM tests — WYSIWYG integration, Milkdown image NodeView, BlobCache StrictMode, shortcuts, and auto-save.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { preloadMarkdownEditorRuntime, type MarkdownEditorActiveState, type MarkdownEditorLoader } from '@helmx/ui'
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
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const richContent = [
      'Separate mechanism from policy cleanly.',
      '',
      '---',
      '',
      '### 原始记录',
      '',
      'Original spoken ramble verbatim.',
    ].join('\n')
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'inbox/2026-04/20260412-1030-idea.md': {
        ...SAMPLE_NOTES['inbox/2026-04/20260412-1030-idea.md']!,
        content: richContent,
      },
    }

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          const p = String(input['path'] ?? '')
          return structuredClone(noteStore[p])
        }
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            sha256: 'sha-idea-saved',
          }
          return { path: p, content, sha256: 'sha-idea-saved', modifiedAt: MODIFIED_IDEA_MS + 1000, size: content.length }
        }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const title = String(input['title'] ?? '')
          const newPath = `inbox/2026-04/${title}.md`
          const prev = noteStore[oldPath]!
          delete noteStore[oldPath]
          noteStore[newPath] = { ...prev, path: newPath, title }
          return {
            oldPath,
            path: newPath,
            title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_IDEA_MS + 2000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'inbox/2026-04/20260412-1030-idea.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      assert.equal(EMOJI_RE.test(stageHost.textContent ?? ''), false, 'WYSIWYG editor must render zero Emoji')
      assert.ok(stageHost.querySelector('.helmx-md-toolbar-mode') === null, 'Notes editor must omit WYSIWYG/Source toggle')
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null, 'initial WYSIWYG mount must not be dirty')
      assert.equal(buttonByText(stageHost, 'Done').disabled, false, 'Done stays enabled even when clean')
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'editing mode must hide read-only doc header to avoid double titles')
      assert.ok(stageHost.querySelector('.notes-wysiwyg-footer') === null, 'permanent shortcut footer must be removed')

      // Unified MarkdownEditor toolbar buttons work seamlessly in WYSIWYG mode
      assert.ok(stageHost.querySelector('button[aria-label="Heading 1"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Heading 2"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Heading 3"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Blockquote"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Code block"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Insert table"]') !== null)
      assert.ok(stageHost.querySelector('button[aria-label="Horizontal rule"]') !== null)

      // `### 原始记录` lives directly inside editable WYSIWYG ProseMirror content (no read-only toggle)
      assert.equal(stageHost.querySelectorAll('.notes-raw-record-toggle').length, 0)
      assert.equal(stageHost.querySelectorAll('.notes-wysiwyg-raw-toggle').length, 0)
      assert.ok((pm.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Bold toolbar button + Heading button + frameless filename title Input + Mod+S saves body & renames file atomically
      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      const h2Btn = stageHost.querySelector('button[aria-label="Heading 2"]') as HTMLButtonElement
      await act(async () => {
        h2Btn.click()
      })
      assert.equal(
        stageHost.querySelector('button[aria-label="Heading 2"]')?.getAttribute('aria-pressed'),
        'true',
        'clicking Heading 2 button updates active heading state',
      )

      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(titleInput, 'Refined Architecture Idea')
      })
      // Typing in title does NOT call rename per keystroke
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)

      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})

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
      assert.equal(mounted.getParams()['path'], 'inbox/2026-04/Refined Architecture Idea.md')
      assert.ok(
        (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'),
        'Mod+S saves immediately while remaining in edit mode',
      )
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'Mod+S must stay in edit mode')
    } finally {
      mounted.unmount()
    }
  })

  test('Title rename validation & conflict: illegal filename chars show inline alert without RPC, duplicate 409 shows conflict error and preserves draft', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'rename') {
          throw Object.assign(new Error('already_exists'), { code: 'already_exists', status: 409 })
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement

      // 1. Illegal filename char `/` triggers inline validation alert without calling backend
      await act(async () => {
        setTextareaValue(titleInput, 'Bad/Title')
      })
      assert.equal(titleInput.getAttribute('aria-invalid'), 'true')
      assert.ok((stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('Title cannot contain'))
      await act(async () => {
        titleInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
      })
      await flushMacrotask()
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 0)

      // 2. Valid title that collides with existing file -> 409 inline error, stays in edit mode
      await act(async () => {
        setTextareaValue(titleInput, 'linked')
      })
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'rename').length, 1)
      assert.ok((stageHost.querySelector('.notes-wysiwyg-title-error')?.textContent ?? '').includes('already exists'))
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)
    } finally {
      mounted.unmount()
    }
  })

  test('Pure standard Markdown plain notes: body-only edits stay 100% YAML-free and double-clicking title renames file via notes.rename', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const plainContent = 'Just a raw plain note without frontmatter or H1.'
    const customNotes: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/plain.md': {
        path: 'topics/plain.md',
        title: 'plain',
        content: plainContent,
        ...noteLineMeta(plainContent),
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: plainContent.length,
        sha256: 'sha-plain-1',
      },
    }
    const customIndex = {
      ...structuredClone(SAMPLE_INDEX),
      notes: [
        ...structuredClone(SAMPLE_INDEX.notes),
        {
          path: 'topics/plain.md',
          title: 'plain',
          excerpt: plainContent,
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: plainContent.length,
          folder: 'topics',
        },
      ],
    }

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(customIndex)
        if (actionId === 'read') return structuredClone(customNotes[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          customNotes[p] = { ...customNotes[p]!, content, ...noteLineMeta(content), sha256: 'sha-saved-no-fm' }
          return { path: p, content, sha256: 'sha-saved-no-fm', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const title = String(input['title'] ?? '')
          const newPath = `topics/${title}.md`
          const prev = customNotes[oldPath]!
          delete customNotes[oldPath]
          customNotes[newPath] = { ...prev, path: newPath, title }
          customIndex.notes = customIndex.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title } : n))
          return {
            oldPath,
            path: newPath,
            title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    // 1. Plain note: always shows editable filename title + inline tags row; body-only edit stays 100% zero-YAML!
    const mountedPlain = await harness.mount({ path: 'topics/plain.md' })
    try {
      const { stageHost } = mountedPlain
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const plainTitleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement | null
      assert.ok(plainTitleInput !== null && plainTitleInput.value === 'plain')

      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const savedPlain = String(harness.logs.actions.find((a) => a.actionId === 'save')!.input['content'] ?? '')
      assert.equal(savedPlain.startsWith('---'), false, 'body-only edit must NOT inject YAML frontmatter into plain note')

      // 2. Double-clicking reading title focuses title input; editing + Done commits atomic `notes.rename` with zero YAML injected!
      const docTitleEl = stageHost.querySelector('h1.notes-doc-title') as HTMLElement | null
      assert.ok(docTitleEl !== null)
      await act(async () => {
        docTitleEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await waitForProseMirror(stageHost)
      const editablePlainTitle = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      assert.ok(document.activeElement === editablePlainTitle, 'double-clicking reading title must focus title editor')
      await act(async () => {
        setTextareaValue(editablePlainTitle, 'Renamed Plain Note')
      })
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const renameCalls = harness.logs.actions.filter((a) => a.actionId === 'rename')
      assert.equal(renameCalls.length, 1)
      assert.deepEqual(renameCalls[0]!.input, { path: 'topics/plain.md', title: 'Renamed Plain Note' })
      assert.equal(mountedPlain.getParams()['path'], 'topics/Renamed Plain Note.md')
      assert.equal(customNotes['topics/Renamed Plain Note.md']!.content.startsWith('---'), false)
    } finally {
      mountedPlain.unmount()
    }
  })

  test('WYSIWYG Mod+Click link navigation: plain click edits text without navigating, Mod+Click opens linked tab while keeping dirty draft alive in background tab', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'save') throw new Error('offline')
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      const linkInPm = [...pm.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')
      assert.ok(linkInPm !== undefined)

      // 1. Plain click does NOT navigate away
      await act(async () => {
        linkInPm.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')

      // 2. Make draft dirty in WYSIWYG, then Mod+Click -> opens linked note in a new tab WITHOUT losing dirty overview draft!
      await setWysiwygBody(stageHost, '# Vault Overview\n\nModified draft with [Linked Guide](./linked.md).')
      const dirtyLink = [...pm.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')!

      await act(async () => {
        dirtyLink.dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], 'topics/linked.md')
      assert.equal(harness.logs.paramUpdates.at(-1)?.push, true)
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2, 'dirty overview tab stays open alongside linked tab')

      // Switching back to overview tab preserves our exact unsaved draft!
      const overviewTabTrigger = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewTabTrigger.click()
      })
      await act(async () => {})
      const overviewTabItem = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      )!
      assert.equal(overviewTabItem.classList.contains('is-dirty'), true)
      assert.ok(stageHost.querySelector('.notes-autosave-status') !== null)
    } finally {
      mounted.unmount()
    }
  })

  test('WYSIWYG graceful fallback: loader failure displays warning Callout and falls back to working Source Textarea', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const failingLoader: MarkdownEditorLoader = {
      load: async () => {
        throw new Error('Milkdown chunk load failed')
      },
      reset: () => {},
    }
    const noteStore = structuredClone(SAMPLE_NOTES)
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      editorLoader: failingLoader,
      onAction: (actionId, input) => {
        if (actionId === 'index') {
          const base = structuredClone(SAMPLE_INDEX)
          for (const [p, doc] of Object.entries(noteStore)) {
            if (!base.notes.some((n) => n.path === p)) {
              base.notes.unshift({
                path: p,
                title: doc.title,
                excerpt: '',
                modifiedAt: doc.modifiedAt,
                size: doc.size,
                folder: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '',
              })
            }
          }
          return base
        }
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = { ...noteStore[p]!, content, ...noteLineMeta(content), sha256: 'sha-fallback-2' }
          return { path: p, content, sha256: 'sha-fallback-2', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await flushMacrotask()
      await act(async () => {})

      assert.ok((stageHost.textContent ?? '').includes('Switched to Source mode'))
      assert.ok((stageHost.textContent ?? '').includes('Milkdown chunk load failed'))

      const fallbackTextarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      assert.ok(fallbackTextarea !== null)
      assert.ok(fallbackTextarea.value.includes('Vault Overview'))

      await act(async () => {
        setTextareaValue(fallbackTextarea, '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
      })
      await act(async () => {
        fallbackTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 1)
      assert.ok(String(saveCalls[0]!.input['content']).includes('# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.'))
    } finally {
      mounted.unmount()
    }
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

      const p2 = runtimeMod.createMarkdownWysiwygEditor({
        container,
        initialMarkdown: '# Vault Overview\n\n![Arch](../../assets/2026-12/arch.png)',
        signal: abort2.signal,
        onUserMarkdownChange: (md) => userChanges2.push(md),
        onSelectionChange: (st) => selectionStates2.push(st),
        resolveImageSrc: async (src) => {
          if (src === '../../assets/2026-12/arch.png') {
            return {
              url: 'blob:milkdown-resolved-arch',
              mime: 'image/png',
              dispose: () => {
                disposedImages += 1
              },
            }
          }
          if (src === '../../assets/2026-12/new.png') {
            return {
              url: 'blob:milkdown-resolved-new',
              mime: 'image/png',
              dispose: () => {
                disposedImages += 1
              },
            }
          }
          return null
        },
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

        // Rendered DOM <img> displays blob: URL while serialized Markdown keeps pure relative path!
        const domImg = pm.querySelector('img.helmx-md-image') as HTMLImageElement | null
        assert.ok(domImg !== null, 'image NodeView must render resolved <img>')
        assert.equal(domImg.getAttribute('src'), 'blob:milkdown-resolved-arch')
        assert.equal(domImg.getAttribute('data-raw-src'), '../../assets/2026-12/arch.png')
        assert.equal(inst2.getMarkdown().includes('blob:'), false, 'serialized Markdown must NEVER contain blob: URL')
        assert.ok(inst2.getMarkdown().includes('![Arch](../../assets/2026-12/arch.png)'))

        // Imperative insertImage & insertLink insert clean relative Markdown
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
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })

    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlSeq = 0
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => {
      urlSeq += 1
      const url = `blob:strict-asset-${urlSeq}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    const strictContent = '---\ntitle: "StrictMode Image Note"\n---\n\n![系统架构图](../../assets/2026-04/arch-demo.png)'
    const strictNote = {
      ...SAMPLE_NOTES[notePath]!,
      title: 'StrictMode Image Note',
      content: strictContent,
      ...noteLineMeta(strictContent),
    }

    try {
      const harness = createHarness({
        locale: 'zh-CN',
        hostedSidebar: true,
        strictMode: true,
        onAction: (actionId, input) => {
          if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
          if (actionId === 'read') {
            if (String(input['path'] ?? '') === notePath) return structuredClone(strictNote)
            return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
          }
          return {}
        },
        onFetchRoute: async (routePath, init) => {
          const method = (init?.method ?? 'GET').toUpperCase()
          if (method === 'GET' && routePath.startsWith('/assets?')) {
            const url = new URL(routePath, 'http://localhost')
            if (url.searchParams.get('path') === 'assets/2026-04/arch-demo.png') {
              return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
                status: 200,
                headers: {
                  'content-type': 'image/png',
                  'content-disposition': 'inline; filename="arch-demo.png"',
                },
              })
            }
          }
          return new Response('{}', { status: 404 })
        },
      })

      const mounted = await harness.mount({ path: notePath })
      try {
        const { stageHost } = mounted
        await flushMacrotask()
        await act(async () => {})

        // Reader mode under <React.StrictMode>: child ResolvedMarkdownImage effect replays BEFORE
        // parent useNotesLibraryModel effect after StrictMode's synthetic disposeAll(), yet still resolves!
        const readerImg = stageHost.querySelector('img.test-resolved-md-img') as HTMLImageElement | null
        assert.ok(readerImg !== null, 'StrictMode reader must render resolved <img> instead of fallback chip')
        assert.match(readerImg.getAttribute('src') ?? '', /^blob:strict-asset-/)
        const activeBlobUrl = readerImg.getAttribute('src')!
        assert.equal(revokedUrls.includes(activeBlobUrl), false, 'active StrictMode blob URL must remain live')

        // Enter WYSIWYG mode under <React.StrictMode>: image preview also resolves to the cached blob URL
        await act(async () => {
          buttonByText(stageHost, '编辑').click()
        })
        await waitForProseMirror(stageHost)
        await flushMacrotask()
        await act(async () => {})

        const wysiwygImg = stageHost.querySelector('img.helmx-md-image') as HTMLImageElement | null
        assert.ok(wysiwygImg !== null, 'StrictMode WYSIWYG must render resolved <img>')
        assert.equal(wysiwygImg.getAttribute('src'), activeBlobUrl)
      } finally {
        mounted.unmount()
      }

      // Every created blob URL across StrictMode mount/replay/unmount must be revoked (zero leaks)!
      assert.ok(createdUrls.length >= 1, 'at least one blob URL must have been created')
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
    const specialContent = '# 架构 [v1] 草稿\n\nBody.'
    const specialNote = {
      path: specialPath,
      title: '架构 [v1]\n草稿',
      content: specialContent,
      ...noteLineMeta(specialContent),
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 64,
      sha256: 'sha-special-1',
    }
    const specialIndex = {
      vaultDir: '/tmp-vault/notes',
      notes: [
        ...SAMPLE_INDEX.notes,
        {
          path: specialPath,
          title: specialNote.title,
          excerpt: 'Body.',
          tags: [],
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: 64,
        },
      ],
      tree: SAMPLE_INDEX.tree,
    }
    const notesByPath: Record<string, typeof specialNote> = {
      ...(SAMPLE_NOTES as Record<string, typeof specialNote>),
      [specialPath]: specialNote,
    }

    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      isSplit: false,
      hostedSidebar: true,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(specialIndex)
        if (actionId === 'read') return structuredClone(notesByPath[String(input.path ?? '')])
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted
      // Standalone Ask AI button is removed from TabStrip trailing (kept in unified TabStrip `...` menu & `A` shortcut)
      assert.equal(
        [...stageHost.querySelectorAll('.helmx-tab-strip-trailing button')].some((b) =>
          (b.textContent ?? '').includes('Ask AI'),
        ),
        false,
        'standalone Ask AI button must not render in TabStrip trailing',
      )
      assert.ok(stageHost.querySelector('.notes-doc-menu-trigger') === null, 'paper header must not render duplicate ... menu')

      // Unified TabStrip `...` menu Ask AI item triggers openAgentStandby with canonical reference
      const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
      assert.ok(tabMenuTrigger !== null)
      await openDropdownMenu(tabMenuTrigger)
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

      // Entering Edit mode disables Ask AI while keeping Reload from disk available in unified TabStrip `...` menu
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
      const editMenuItems = [...document.body.querySelectorAll('[role="menuitem"]')] as HTMLElement[]
      const editAskItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Ask AI'))
      const editReloadItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Reload from disk'))
      assert.ok(editAskItem !== undefined && editAskItem.getAttribute('aria-disabled') === 'true', 'Ask AI menu item must be disabled in edit mode')
      assert.ok(editReloadItem !== undefined && editReloadItem.getAttribute('aria-disabled') !== 'true', 'Reload menu item must stay enabled in edit mode')
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
    } finally {
      mounted.unmount()
    }

    // Split-pane Notes Library with special path & bracketed title still passes split: true
    const splitHarness = createHarness({
      locale: 'zh-CN',
      isSplit: true,
      hostedSidebar: false,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(specialIndex)
        if (actionId === 'read') return structuredClone(notesByPath[String(input.path ?? '')])
        return {}
      },
    })
    const splitMounted = await splitHarness.mount({ path: specialPath })
    try {
      const { stageHost } = splitMounted
      const zhTabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
      assert.ok(zhTabMenuTrigger !== null)
      await openDropdownMenu(zhTabMenuTrigger)
      await clickMenuItemByText(document.body, '问 AI')
      assert.deepEqual(splitHarness.logs.standbyCalls, [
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
    } finally {
      splitMounted.unmount()
    }
  })

  test('Single-key shortcuts (N/E/A) + focus hand-off (title Enter -> body) + shortcut tooltips', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    let createSeq = 0
    const harness = createHarness({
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
          createSeq += 1
          const folder = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
          const newPath = `${folder}/20261204-0953-untitled-${createSeq}.md`
          const content = '---\ntitle: ""\ncaptured_at: "2026-12-04T09:53:00+08:00"\n---\n\n'
          const created = {
            path: newPath,
            title: `20261204-0953-untitled-${createSeq}`,
            content,
            ...noteLineMeta(content),
            tags: [],
            capturedAt: '2026-12-04T09:53:00+08:00',
            modifiedAt: MODIFIED_OVERVIEW_MS + 5000,
            size: content.length,
            sha256: `sha-created-${createSeq}`,
          }
          noteStore[newPath] = created
          return structuredClone(created)
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { stageHost } = mounted

      // Reading mode keeps button labels clean (shortcut hints live in tooltips)
      const newNoteBtn = buttonByText(stageHost, 'New Note')
      const editBtn = buttonByText(stageHost, 'Edit')
      assert.equal(newNoteBtn.textContent?.trim(), 'New Note')
      assert.equal(editBtn.textContent?.trim(), 'Edit')
      assert.ok(newNoteBtn.title.includes('(N)'))
      assert.ok(editBtn.title.includes('(E)'))

      const dispatchNotesCommand = (
        commandId: 'new-note' | 'edit-note' | 'ask-ai-note',
        panel: 'primary' | 'split' = 'primary',
      ): void => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', {
            detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:notes', commandId },
          }),
        )
      }

      // 1. Triggering `ask-ai-note` (`A`) in reading mode without selection opens Notes Assistant with whole-note ref
      await act(async () => {
        dispatchNotesCommand('ask-ai-note')
      })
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

      // 1b. Pressing `a` with an active reading prose selection stages exact `#L<line>` ref and dismisses SelectionAskBar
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
      assert.ok(stageHost.querySelector('[data-notes-selection-bar="true"]') !== null, 'selection bar opens on prose selection')
      await act(async () => {
        dispatchNotesCommand('ask-ai-note')
      })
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
      assert.ok(stageHost.querySelector('[data-notes-selection-bar="true"]') === null, 'selection bar dismisses after pressing A')

      // 2. Triggering `edit-note` (`E`) in reading mode enters edit mode & focuses body editor
      await act(async () => {
        dispatchNotesCommand('edit-note')
      })
      const pm = await waitForProseMirror(stageHost)
      await waitForCondition(() => document.activeElement === pm)
      assert.ok(document.activeElement === pm, 'pressing E must focus WYSIWYG body editor')

      // While editing, neither raw `n`/`a` nor host command events hijack editing
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
        dispatchNotesCommand('new-note')
        dispatchNotesCommand('ask-ai-note')
      })
      assert.equal(createSeq, 0, 'single keys while editing must not trigger shortcuts')
      assert.equal(harness.logs.standbyCalls.length, 2)

      // Exit edit mode via Done (clean button text without inline Kbd badge)
      const doneBtn = buttonByText(stageHost, 'Done')
      assert.equal(doneBtn.textContent?.trim(), 'Done')
      await act(async () => {
        doneBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      // 3. Triggering `new-note` (`N`) in reading mode (or list mode) creates a new note, enters edit mode, and focuses title input
      await act(async () => {
        dispatchNotesCommand('new-note')
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(createSeq, 1)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement | null
      assert.ok(titleInput !== null, 'newly created note must render inline frontmatter title input')
      assert.ok(document.activeElement === titleInput, 'pressing N must focus title input immediately')

      // 4. Pressing plain Enter in title input moves focus to body editor
      const newPm = await waitForProseMirror(stageHost)
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => document.activeElement === newPm)
      assert.ok(document.activeElement === newPm, 'plain Enter in title input must focus body editor')
    } finally {
      mounted.unmount()
    }
  })

  test('Shortcut guardrails: ignores editable targets, modifier chords (Ctrl+A/E/N), overlays, and unfocused split panes', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'create') {
          const emptyContent = '---\ntitle: ""\n---\n\n'
          return {
            path: 'inbox/2026-12/should-not-create.md',
            title: 'Should Not Create',
            content: emptyContent,
            ...noteLineMeta(emptyContent),
            tags: [],
            modifiedAt: MODIFIED_OVERVIEW_MS,
            size: 20,
            sha256: 'sha-x',
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/overview.md' })
    try {
      const { host, stageHost, sidebarSlot } = mounted

      // 1. Modifier chords (Ctrl+A, Ctrl+E, Ctrl+N, Meta+A, Alt+E, Shift+N) never trigger single-key shortcuts
      for (const init of [
        { key: 'a', ctrlKey: true },
        { key: 'e', ctrlKey: true },
        { key: 'n', ctrlKey: true },
        { key: 'a', metaKey: true },
        { key: 'e', altKey: true },
        { key: 'N', shiftKey: true },
      ]) {
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true }))
        })
      }
      assert.equal(harness.logs.standbyCalls.length, 0)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
      assert.ok(stageHost.querySelector('h1.notes-doc-title') !== null)

      // 2. Editable target (sidebar SearchBox input) blocks E/A/N
      const searchInput = sidebarSlot!.querySelector('input') as HTMLInputElement
      searchInput.focus()
      await act(async () => {
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
        searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
      })
      assert.equal(harness.logs.standbyCalls.length, 0)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
      searchInput.blur()

      const dispatchNotesCommand = (
        commandId: 'new-note' | 'edit-note' | 'ask-ai-note',
        panel: 'primary' | 'split' = 'primary',
      ): void => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', {
            detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:notes', commandId },
          }),
        )
      }

      // 3. Open overlay (TabStrip ... DropdownMenu) blocks E/A/N
      const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
      await openDropdownMenu(tabMenuTrigger)
      await act(async () => {
        dispatchNotesCommand('new-note')
      })
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)
      // Close dropdown via Escape
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await act(async () => {})

      // 4. Unfocused split pane blocks E/A/N; focused split pane allows them
      const panesWrap = document.createElement('div')
      panesWrap.className = 'helmx-panes has-right'
      const primaryPane = document.createElement('div')
      primaryPane.setAttribute('data-helmx-panel', 'primary')
      const splitPane = document.createElement('div')
      splitPane.setAttribute('data-helmx-panel', 'split')
      splitPane.setAttribute('data-helmx-panel-focused', 'true')
      host.parentElement!.insertBefore(panesWrap, host)
      panesWrap.appendChild(primaryPane)
      panesWrap.appendChild(splitPane)
      primaryPane.appendChild(host)

      await act(async () => {
        dispatchNotesCommand('edit-note', 'primary')
        dispatchNotesCommand('ask-ai-note', 'primary')
        dispatchNotesCommand('new-note', 'primary')
      })
      assert.equal(harness.logs.standbyCalls.length, 0, 'unfocused primary pane must ignore single-key shortcuts')
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)

      // Move panel focus to primaryPane -> E triggers edit!
      splitPane.removeAttribute('data-helmx-panel-focused')
      primaryPane.setAttribute('data-helmx-panel-focused', 'true')
      await act(async () => {
        dispatchNotesCommand('edit-note', 'primary')
      })
      await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'focused pane handles E')
    } finally {
      mounted.unmount()
      for (const leftover of [...document.body.querySelectorAll('.helmx-panes')]) {
        leftover.remove()
      }
    }
  })

  test('Auto-save lifecycle: debounced save keeps Milkdown mounted, coalesces in-flight edits with fresh sha256, pauses on 409, and flushes on tab switch/close', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    const noteStore = structuredClone(SAMPLE_NOTES)
    const richIdea = [
      'First body.',
      '',
      '---',
      '',
      '### 原始记录',
      '',
      'Raw ramble preserved.',
    ].join('\n')
    noteStore['inbox/2026-04/20260412-1030-idea.md'] = {
      ...noteStore['inbox/2026-04/20260412-1030-idea.md']!,
      content: richIdea,
      ...noteLineMeta(richIdea),
      sha256: 'sha-1',
    }

    let saveGate: ReturnType<typeof createDeferred<void>> | null = null
    let fail409 = false
    let saveSeq = 1
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 25,
      editorLoader: createDomWysiwygLoader(editorCounters),
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          if (saveGate !== null) {
            const g = saveGate
            saveGate = null
            await g.promise
          }
          if (fail409) {
            throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
          }
          saveSeq += 1
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          const sha = `sha-${saveSeq}`
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            sha256: sha,
          }
          return { path: p, content, sha256: sha, modifiedAt: MODIFIED_IDEA_MS + saveSeq * 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'inbox/2026-04/20260412-1030-idea.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      assert.equal(editorCounters.mounts, 1)
      assert.ok((pm.textContent ?? '').includes('Raw ramble preserved.'))

      // 1. Edit body -> debounced auto-save fires automatically, inputs NEVER disabled, Milkdown NOT remounted
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      await setWysiwygBody(stageHost, 'Auto saved body v1')
      assert.equal(titleInput.disabled, false)

      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 1)
      await act(async () => {})
      assert.equal(editorCounters.mounts, 1, 'auto-save must not remount Milkdown')
      assert.equal(editorCounters.destroys, 0)
      assert.equal(titleInput.disabled, false, 'title input must never be disabled during/after auto-save')
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

      // Undo history survives auto-save!
      await act(async () => {
        ;(stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement).click()
      })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 2)
      await act(async () => {})
      assert.ok(pm.isConnected)
      await act(async () => {
        ;(stageHost.querySelector('button[aria-label="Undo"]') as HTMLButtonElement).click()
      })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 3)
      await act(async () => {})

      // 2. Coalescing in-flight edits: hold save #4 with gate, edit again while in flight -> save #5 uses save #4's sha!
      const coalesceGate = createDeferred<void>()
      saveGate = coalesceGate
      await setWysiwygBody(stageHost, 'Coalesce V1')
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 4)
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saving'))

      // Edit V2 while save #4 is still in flight
      await setWysiwygBody(stageHost, 'Coalesce V2')
      await act(async () => {
        coalesceGate.resolve()
      })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 5)
      await act(async () => {})
      const saves = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saves[3]!.input['expectedSha256'], 'sha-4')
      assert.equal(saves[4]!.input['expectedSha256'], 'sha-5', 'coalesced follow-up save must use fresh sha256')
      assert.ok(String(saves[4]!.input['content']).includes('Coalesce V2'))

      // 3. Switching away before debounce expires immediately flushes dirty edit, and closing dirty tab auto-flushes & closes without ConfirmDialog
      await setWysiwygBody(stageHost, 'Flushed On Switch clean body')
      const listToggleBtn = stageHost.querySelector('.notes-list-tab-btn') as HTMLButtonElement
      assert.ok(listToggleBtn !== null, 'leading list toggle button must render when note tabs are open')
      await act(async () => {
        listToggleBtn.click()
      })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 6)
      assert.ok(
        String(harness.logs.actions.filter((a) => a.actionId === 'save')[5]!.input['content']).includes(
          'Flushed On Switch',
        ),
      )

      const ideaTabItem = [...stageHost.querySelectorAll('.helmx-tab-strip-item')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      )!
      await act(async () => {
        ;(ideaTabItem.querySelector('.helmx-tab-strip-trigger') as HTMLButtonElement).click()
      })
      await act(async () => {})

      // 4. 409 conflict pauses auto-save retries and triggers ConfirmDialog if user tries to close conflicted dirty tab
      fail409 = true
      await setWysiwygBody(stageHost, 'Conflict body')
      await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
      await flushMacrotask(60)
      assert.equal(
        harness.logs.actions.filter((a) => a.actionId === 'save').length,
        7,
        '409 conflict must pause auto-save',
      )

      await act(async () => {
        ;(
          [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
            .find((el) => (el.textContent ?? '').includes('Quick Architecture Idea'))!
            .querySelector('.helmx-tab-strip-close') as HTMLButtonElement
        ).click()
      })
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'))
      await act(async () => {
        buttonByText(stageHost, 'Discard changes').click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined)

      // 5. Open Vault Overview, edit, and immediately click close `x` -> auto-flushes save and closes WITHOUT ConfirmDialog!
      fail409 = false
      const overviewCard = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewCard.click()
      })
      await flushMacrotask()
      await act(async () => {})
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await setWysiwygBody(stageHost, 'Auto flush before close!')
      const overviewTabClose = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
        .find((el) => (el.textContent ?? '').includes('Vault Overview'))!
        .querySelector('.helmx-tab-strip-close') as HTMLButtonElement
      await act(async () => {
        overviewTabClose.click()
      })
      await waitForCondition(() => mounted.getParams()['path'] === undefined)
      assert.equal((stageHost.textContent ?? '').includes('Discard unsaved changes?'), false)
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'save').length, 8)
      assert.ok(String(harness.logs.actions.filter((a) => a.actionId === 'save')[7]!.input['content']).includes('Auto flush before close!'))
    } finally {
      mounted.unmount()
    }
  })

  test('Ctrl+Enter / Cmd+Enter saves and returns to reading mode across WYSIWYG, Source, and Title (waits for in-flight save, stays in edit on error)', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    let holdSave: ReturnType<typeof createDeferred<void>> | null = null
    let failSave = false
    let saveCount = 0

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          if (holdSave !== null) {
            const g = holdSave
            holdSave = null
            await g.promise
          }
          if (failSave) {
            throw new Error('save rejected')
          }
          saveCount += 1
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            ...noteLineMeta(content),
            sha256: `sha-enter-${saveCount}`,
          }
          return { path: p, content, sha256: `sha-enter-${saveCount}`, modifiedAt: MODIFIED_IDEA_MS + saveCount * 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'inbox/2026-04/20260412-1030-idea.md' })
    try {
      const { stageHost } = mounted

      // 1. Ctrl+Enter in WYSIWYG ProseMirror flushes dirty edit & returns to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      await act(async () => {
        ;(stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement).click()
      })
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(saveCount, 1)

      // 2. Cmd+Enter in WYSIWYG awaits an in-flight save + coalesced edits before returning to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm2 = await waitForProseMirror(stageHost)

      const inFlightGate = createDeferred<void>()
      holdSave = inFlightGate
      await setWysiwygBody(stageHost, 'Inflight Step 1')
      // Start manual Ctrl+S in flight
      await act(async () => {
        pm2.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      // Edit again and immediately press Cmd+Enter while save #2 is in flight
      await setWysiwygBody(stageHost, 'Inflight Step 2')
      await act(async () => {
        pm2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
      })
      // Still in edit mode until in-flight save finishes
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)

      await act(async () => {
        inFlightGate.resolve()
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(saveCount, 3, 'Cmd+Enter must wait for in-flight save + flush latest edit before exiting')
      assert.ok(noteStore['inbox/2026-04/20260412-1030-idea.md']!.content.includes('Inflight Step 2'))

      // 3. Ctrl+Enter in title input: stays in edit mode if body save fails, exits once save succeeds
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      failSave = true
      await setWysiwygBody(stageHost, 'Body failure check')
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'failed save must keep user in edit mode')
      assert.ok((stageHost.textContent ?? '').includes('save rejected'))

      failSave = false
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(saveCount, 4)
    } finally {
      mounted.unmount()
    }
  })

  test('Esc layered exit-edit: inner overlays ([[ completer, link popover) close first, then AI rewrite card, then save & exit (stays on error, IME-safe, stops window propagation)', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    let failSave = false
    let saveCount = 0

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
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
        if (actionId === 'save') {
          if (failSave) throw new Error('esc save rejected')
          saveCount += 1
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = {
            ...noteStore[p]!,
            content,
            ...noteLineMeta(content),
            sha256: `sha-esc-${saveCount}`,
          }
          return { path: p, content, sha256: `sha-esc-${saveCount}`, modifiedAt: MODIFIED_IDEA_MS + saveCount * 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'inbox/2026-04/20260412-1030-idea.md' })
    let windowEscCount = 0
    const onWindowEsc = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        windowEscCount += 1
      }
    }
    window.addEventListener('keydown', onWindowEsc)
    try {
      const { stageHost } = mounted

      // Enter Edit mode and verify Done button title includes Esc
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)
      const doneBtn = buttonByText(stageHost, 'Done')
      assert.ok((doneBtn.getAttribute('title') ?? '').includes('Esc /'), 'Done tooltip must advertise Esc shortcut')

      // 1) Link edit popover open with focus on Apply button (NOT input): Esc yields to popover and must NOT exit edit
      const linkTriggerBtn = stageHost.querySelector('button[aria-label="Link"]') as HTMLButtonElement | null
      assert.ok(linkTriggerBtn !== null)
      await act(async () => {
        linkTriggerBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      const applyLinkBtn = stageHost.querySelector('.helmx-md-link-popover button') as HTMLButtonElement | null
      assert.ok(applyLinkBtn !== null, 'Link popover must open')
      await act(async () => {
        applyLinkBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'Esc while link popover is open must NOT exit editing')
      // Close link popover cleanly if still mounted in happy-dom
      if (stageHost.querySelector('.helmx-md-link-popover') !== null) {
        const linkInput = stageHost.querySelector('.helmx-md-link-popover input') as HTMLInputElement
        await act(async () => {
          linkInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        await act(async () => {})
      }

      // 2) Open [[ link completer in WYSIWYG -> Esc closes completer ONLY and stays in edit mode
      await setWysiwygBody(stageHost, 'See [[over')
      await waitForCondition(() => stageHost.querySelector('[data-notes-link-completer="true"]') !== null)
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('[data-notes-link-completer="true"]') === null, 'Esc must close [[ link completer')
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'closing [[ completer via Esc must keep editing')

      // 3) Open AI rewrite card via Mod+Shift+R on WYSIWYG selection -> Esc from non-input button inside card closes card ONLY, stays in edit mode
      await setWysiwygBody(stageHost, 'Rewrite target sentence.')
      const pNode = pm.querySelector('p')!
      const textNode = pNode.firstChild!
      const range = document.createRange()
      range.setStart(textNode, 0)
      range.setEnd(textNode, (textNode.textContent ?? '').length)
      const sel = window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      await act(async () => {
        pm.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'R',
            ctrlKey: true,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        )
      })
      await waitForCondition(() => stageHost.querySelector('[data-notes-rewrite-card="true"]') !== null)
      const presetBtn = stageHost.querySelector('[data-notes-rewrite-card="true"] .notes-rewrite-presets button') as HTMLButtonElement
      assert.ok(presetBtn !== null)
      await act(async () => {
        presetBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('[data-notes-rewrite-card="true"]') === null, 'Esc must close AI rewrite card')
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'closing rewrite card via Esc must keep editing')

      // 4) IME composing Esc must NOT exit editing
      await act(async () => {
        pm.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
          }),
        )
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'IME composing Esc must not exit editing')

      // 5) Save failure keeps user in edit mode on Esc; once save succeeds, Esc saves and returns to reading mode without leaking to window
      failSave = true
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'failed save on Esc must keep edit mode')
      assert.ok((stageHost.textContent ?? '').includes('esc save rejected'))

      failSave = false
      windowEscCount = 0
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(saveCount, 1)
      assert.equal(windowEscCount, 0, 'handled Esc must not leak unhandled to window global shortcuts')

      // 6) Clean Esc from Title input and WYSIWYG body both return to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      await act(async () => {
        titleInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)

      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm2 = await waitForProseMirror(stageHost)
      await act(async () => {
        pm2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(windowEscCount, 0, 'handled Esc from Title/WYSIWYG must not leak unhandled to window')
    } finally {
      window.removeEventListener('keydown', onWindowEsc)
      mounted.unmount()
    }
  })

  test('Editing UX upgrades: direct Markdown paste rendering in WYSIWYG, filename title rename, and single Copy full note action', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const initialContent = 'Initial paragraph.'
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/plain-ux.md': {
        path: 'topics/plain-ux.md',
        title: 'plain-ux',
        content: initialContent,
        ...noteLineMeta(initialContent),
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: initialContent.length,
        sha256: 'sha-plain-ux-1',
      },
    }
    const customIndex = {
      ...structuredClone(SAMPLE_INDEX),
      notes: [
        ...structuredClone(SAMPLE_INDEX.notes),
        {
          path: 'topics/plain-ux.md',
          title: 'plain-ux',
          excerpt: 'Initial paragraph.',
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: initialContent.length,
          folder: 'topics',
        },
      ],
    }

    const realLoader: MarkdownEditorLoader = {
      load: () => preloadMarkdownEditorRuntime(),
      reset: () => {},
    }

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      editorLoader: realLoader,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(customIndex)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const content = String(input['content'] ?? '')
          noteStore[p] = { ...noteStore[p]!, content, ...noteLineMeta(content), sha256: 'sha-plain-ux-2' }
          return { path: p, content, sha256: 'sha-plain-ux-2', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        if (actionId === 'rename') {
          const oldPath = String(input['path'] ?? '')
          const title = String(input['title'] ?? '')
          const newPath = `topics/${title}.md`
          const prev = noteStore[oldPath]!
          delete noteStore[oldPath]
          noteStore[newPath] = { ...prev, path: newPath, title }
          customIndex.notes = customIndex.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title } : n))
          return {
            oldPath,
            path: newPath,
            title,
            updatedLinks: [],
            sha256: prev.sha256,
            modifiedAt: MODIFIED_OVERVIEW_MS + 2000,
            size: prev.content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/plain-ux.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)

      // 1. Frameless filename title editing
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement | null
      assert.ok(titleInput !== null && titleInput.value === 'plain-ux')
      await act(async () => {
        setTextareaValue(titleInput, 'Structured Notes UX')
      })

      // 2. Paste Markdown directly in WYSIWYG -> renders heading & list nodes immediately
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: {
          files: [],
          items: [],
          getData: (type: string) =>
            type === 'text/plain' ? '## Pasted Section\n\n- **Direct** render' : '',
        },
      })
      await act(async () => {
        pm.dispatchEvent(pasteEvent)
        await Promise.resolve()
      })
      assert.ok(pm.querySelector('h2')?.textContent?.includes('Pasted Section'))
      assert.ok(pm.querySelector('strong')?.textContent === 'Direct')

      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})

      const saved = String(harness.logs.actions.find((a) => a.actionId === 'save')?.input['content'] ?? '')
      assert.equal(saved.startsWith('---'), false, 'saved note must stay 100% standard Markdown')
      assert.ok(saved.includes('## Pasted Section'))
      assert.ok(saved.includes('**Direct**'))
      const renameCall = harness.logs.actions.find((a) => a.actionId === 'rename')
      assert.ok(renameCall !== undefined)
      assert.deepEqual(renameCall.input, { path: 'topics/plain-ux.md', title: 'Structured Notes UX' })

      // 3. TabStrip `...` menu exposes single Copy full note action promoting filename title to H1
      const copied: string[] = []
      const origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text)
          },
        },
      })
      try {
        const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement | null
        assert.ok(tabMenuTrigger !== null)
        await openDropdownMenu(tabMenuTrigger)
        const menuLabels = [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        assert.equal(menuLabels.some((l) => l.includes('Copy raw source')), false)
        await clickMenuItemByText(document.body, 'Copy full note')
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copied.length, 1)
        assert.ok(copied[0]!.startsWith('# Structured Notes UX\n\n'))
        assert.ok(copied[0]!.includes('## Pasted Section'))
      } finally {
        if (origClipboardDesc !== undefined) {
          Object.defineProperty(navigator, 'clipboard', origClipboardDesc)
        } else {
          delete (navigator as unknown as { clipboard?: unknown }).clipboard
        }
      }
    } finally {
      mounted.unmount()
    }
  })

  test('Edit-mode live sync: self-save followed by immediate AI edit, IME deferral, TOCTOU dirty conflict with safe reload/overwrite exits, and background 404 preservation', async () => {
    let metaRev = 1
    setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
    const noteStore = structuredClone(SAMPLE_NOTES)
    const notePath = 'topics/overview.md'
    let holdRead: ReturnType<typeof createDeferred<void>> | null = null
    let failRead404 = false
    let saveSeq = 1

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') {
          if (holdRead !== null) {
            const g = holdRead
            holdRead = null
            await g.promise
          }
          if (failRead404) {
            throw Object.assign(new Error('not_found'), { code: 'not_found', status: 404 })
          }
          return structuredClone(noteStore[String(input['path'] ?? '')])
        }
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const expectedSha = input['expectedSha256']
          const current = noteStore[p]!
          if (expectedSha !== undefined && expectedSha !== current.sha256) {
            throw Object.assign(new Error('modified on disk'), { code: 'conflict', status: 409 })
          }
          saveSeq += 1
          const content = String(input['content'] ?? '')
          const nextSha = `sha-save-${saveSeq}`
          noteStore[p] = {
            ...current,
            content,
            ...noteLineMeta(content),
            sha256: nextSha,
            modifiedAt: MODIFIED_OVERVIEW_MS + saveSeq * 1000,
            size: content.length,
          }
          // Mirror backend: bump meta.rev synchronously BEFORE save response resolves
          metaRev += 1
          setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
          return {
            path: p,
            content,
            sha256: nextSha,
            modifiedAt: noteStore[p]!.modifiedAt,
            size: content.length,
          }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: notePath })
    const bumpExternalNote = async (content: string, sha256: string): Promise<void> => {
      noteStore[notePath] = {
        ...noteStore[notePath]!,
        content,
        ...noteLineMeta(content),
        sha256,
        modifiedAt: Date.now(),
        size: content.length,
      }
      metaRev += 1
      setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
      await mounted.rerender()
    }

    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)

      // 1. Self-save followed immediately (< 2s) by an AI edit MUST sync into clean edit mode (never swallowed by selfSaveAck)
      await setWysiwygBody(stageHost, 'Local saved paragraph')
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await mounted.rerender()
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))

      await bumpExternalNote('Local saved paragraph\n\nAppended immediately by AI.', 'sha-ai-1')
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Appended immediately by AI.'))
      assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

      // 2. IME composition guard: external update during compositionstart is deferred until compositionend
      await act(async () => {
        pm.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      })
      await bumpExternalNote('Updated during cancelled IME', 'sha-ai-ime-cancel')
      await flushMacrotask()
      await act(async () => {})
      assert.equal(
        getWysiwygBody(stageHost).includes('Updated during cancelled IME'),
        false,
        'remote sync must NOT interrupt active IME composition',
      )
      // Cancel IME without mutating doc -> deferred sync applies cleanly on compositionend
      await act(async () => {
        pm.dispatchEvent(new Event('compositionend', { bubbles: true }))
      })
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Updated during cancelled IME'))

      // IME commit makes editor dirty -> deferred sync transitions to conflict without overwriting committed text
      await act(async () => {
        pm.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      })
      await bumpExternalNote('Updated during committed IME', 'sha-ai-ime-commit')
      await flushMacrotask()
      await act(async () => {})
      await setWysiwygBody(stageHost, '中文已上屏草稿')
      await act(async () => {
        pm.dispatchEvent(new Event('compositionend', { bubbles: true }))
      })
      await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
      assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿', 'committed IME draft must never be overwritten')

      // 3. Conflict banner exposes both Reload latest (with dirty ConfirmDialog) and Overwrite with my changes (CAS)
      await act(async () => {
        buttonByText(stageHost, 'Reload latest').click()
      })
      assert.ok((stageHost.textContent ?? '').includes('Discard unsaved changes?'), 'reloading dirty draft must confirm first')
      await act(async () => {
        buttonByText(stageHost, 'Keep editing').click()
      })
      assert.equal(getWysiwygBody(stageHost), '中文已上屏草稿')

      // Overwrite with my changes uses the proactively observed remote sha256 (`sha-ai-ime-commit`) for safe CAS!
      await act(async () => {
        buttonByText(stageHost, 'Overwrite with my changes').click()
      })
      await waitForCondition(() => !(stageHost.textContent ?? '').includes('Modified on disk'))
      const overwriteCall = harness.logs.actions.filter((a) => a.actionId === 'save').at(-1)
      assert.ok(overwriteCall !== undefined)
      assert.equal(overwriteCall.input['expectedSha256'], 'sha-ai-ime-commit')
      assert.equal(noteStore[notePath]!.content, '中文已上屏草稿')

      // 4. TOCTOU race: read starts while clean, user edits before read resolves -> preserves draft & flags conflict
      const readGate = createDeferred<void>()
      holdRead = readGate
      await bumpExternalNote('Remote edit racing with user typing', 'sha-race-remote')
      await setWysiwygBody(stageHost, 'User started typing mid-read')
      await act(async () => {
        readGate.resolve()
      })
      await waitForCondition(() => (stageHost.textContent ?? '').includes('Modified on disk'))
      assert.equal(getWysiwygBody(stageHost), 'User started typing mid-read', 'in-flight read must not clobber newly typed text')

      // Confirming Reload latest discards dirty draft and loads remote version
      await act(async () => {
        buttonByText(stageHost, 'Reload latest').click()
      })
      const confirmButtons = [...stageHost.querySelectorAll('button')].filter(
        (b) => (b.textContent ?? '').trim() === 'Reload latest',
      )
      await act(async () => {
        confirmButtons[confirmButtons.length - 1]!.click()
      })
      await waitForCondition(() => getWysiwygBody(stageHost).includes('Remote edit racing with user typing'))
      assert.equal((stageHost.textContent ?? '').includes('Modified on disk'), false)

      // 5. Background 404 during edit (e.g. external delete/rename) keeps editor mounted and preserves draft
      await setWysiwygBody(stageHost, 'Draft preserved despite external 404')
      failRead404 = true
      metaRev += 1
      setBuiltinClientStub({ docs: { meta: { rev: metaRev } }, conversations: [] })
      await mounted.rerender()
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'background 404 must not unmount active editor')
      assert.equal(getWysiwygBody(stageHost), 'Draft preserved despite external 404')
    } finally {
      mounted.unmount()
    }
  })

  test('Reading <-> Editing viewport anchor preserves block position with sticky toolbar compensation, double-click relative coordinates, and loading minHeight guard', async () => {
    const anchorMod = (await importBuiltinClientModule('builtin:notes', 'viewport-anchor.ts')) as {
      captureNoteViewportSnapshot: (
        scroller: HTMLElement | null,
        sourceMode: 'read' | 'edit',
        options?: { clickedElement?: Element | null; clientX?: number; clientY?: number },
      ) => {
        sourceMode: 'read' | 'edit'
        intent: 'viewport' | 'double-click'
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
          pointer?: { clientX: number; ratioY: number }
        } | null
      } | null
      restoreNoteViewportSnapshot: (
        scroller: HTMLElement | null,
        targetMode: 'read' | 'edit',
        snapshot: unknown,
      ) => {
        matchedBlockEl: HTMLElement | null
        toolbarHeight: number
        appliedScrollTop: number
      }
      computeEditorFocusTarget: (
        restoreResult: unknown,
        snapshot: unknown,
      ) => { point: { clientX: number; clientY: number }; avoidCodeBlockPreview: boolean } | null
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

    // --- Part A: Pure DOM anchor capture/restore across reading <-> editing geometry differences ---
    const scroller = document.createElement('div')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2400 })
    scroller.scrollTop = 900
    mockRect(scroller, 100, 600, 0, 720)

    const readHost = document.createElement('div')
    readHost.className = 'notes-reader-prose-host'
    const readFrontmatterCard = document.createElement('section')
    readFrontmatterCard.className = 'md-frontmatter-card'
    const readFrontmatterPre = document.createElement('pre')
    readFrontmatterPre.className = 'md-frontmatter-block'
    readFrontmatterPre.textContent = 'owner: alice\ntier: fast'
    readFrontmatterCard.appendChild(readFrontmatterPre)
    const readP1 = document.createElement('p')
    readP1.textContent = 'Repeated section'
    const readList = document.createElement('ul')
    const readTightLi = document.createElement('li')
    readTightLi.textContent = 'Tight list item in reading view'
    readList.appendChild(readTightLi)
    const readP2 = document.createElement('p')
    readP2.textContent = 'Repeated section'
    readHost.append(readFrontmatterCard, readP1, readList, readP2)
    scroller.appendChild(readHost)

    // Reading layout: frontmatter block scalar <pre> is ignored by anchor collection;
    // readP1 scrolled out above fold, tight <li> sits right at viewport top (+10px), readP2 below (+220px).
    mockRect(readFrontmatterPre, 105, 36)
    mockRect(readP1, -300, 40)
    mockRect(readTightLi, 110, 32)
    mockRect(readP2, 320, 60)

    const readViewportSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'read')
    assert.ok(readViewportSnap !== null)
    assert.equal(readViewportSnap.intent, 'viewport')
    assert.equal(readViewportSnap.block?.tag, 'text')
    assert.equal(readViewportSnap.block?.textKey, 'Tight list item in reading view')
    assert.equal(readViewportSnap.block?.blockIndex, 1)
    assert.equal(readViewportSnap.block?.totalBlocks, 3)
    assert.equal(readViewportSnap.block?.offsetFromVisibleTop, 10)

    // Double-clicking readP2 (2nd occurrence of "Repeated section") records occurrence=1 and relative ratioY=0.5
    const dblSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'read', {
      clickedElement: readP2,
      clientX: 180,
      clientY: 350, // top=320, height=60 -> ratioY=0.5
    })
    assert.ok(dblSnap !== null)
    assert.equal(dblSnap.intent, 'double-click')
    assert.equal(dblSnap.block?.occurrence, 1)
    assert.equal(dblSnap.block?.pointer?.clientX, 180)
    assert.equal(dblSnap.block?.pointer?.ratioY, 0.5)

    // Switch scroller DOM to editing mode with a 40px sticky toolbar + expanded YAML frontmatter shifting all blocks down by +140px
    scroller.replaceChildren()
    const toolbar = document.createElement('div')
    toolbar.className = 'helmx-md-toolbar'
    mockRect(toolbar, 100, 40, 0, 720)
    const pmHost = document.createElement('div')
    pmHost.className = 'helmx-md-prosemirror'
    const editP1 = document.createElement('p')
    editP1.textContent = 'Repeated section'
    const editList = document.createElement('ul')
    const editLi = document.createElement('li')
    const editLiP = document.createElement('p')
    editLiP.textContent = 'Tight list item in reading view'
    editLi.appendChild(editLiP)
    editList.appendChild(editLi)
    const editP2 = document.createElement('p')
    editP2.textContent = 'Repeated section'
    pmHost.append(editP1, editList, editP2)
    scroller.append(toolbar, pmHost)

    // Editing DOM starts at scrollTop=0; editLiP is at document Y=1150 (shifted +140px by frontmatter/header)
    scroller.scrollTop = 0
    const syncEditRects = (): void => {
      mockRect(editP1, 100 + 700 - scroller.scrollTop, 40)
      mockRect(editLiP, 100 + 1150 - scroller.scrollTop, 32)
      mockRect(editP2, 100 + 1360 - scroller.scrollTop, 60)
    }
    syncEditRects()

    // 1. Viewport restore aligns editLiP right below the 40px sticky toolbar (offset = 40 + 10 = 50 -> scrollTop = 1100)
    const editRestored = anchorMod.restoreNoteViewportSnapshot(scroller, 'edit', readViewportSnap)
    assert.ok(editRestored.matchedBlockEl === editLiP, 'tight reading <li> matches Milkdown <li><p>')
    assert.equal(editRestored.appliedScrollTop, 1100, 'compensates for both frontmatter shift and 40px sticky toolbar')
    syncEditRects()
    const viewportFocusTarget = anchorMod.computeEditorFocusTarget(editRestored, readViewportSnap)
    assert.ok(viewportFocusTarget !== null)
    assert.equal(viewportFocusTarget.avoidCodeBlockPreview, true)
    assert.ok(viewportFocusTarget.point.clientY >= 100 + 40 + 12, 'caret probe stays below sticky toolbar')

    // 2. Double-click restore keeps readP2 at exact screen offset (+220px, well below 40px toolbar) and recomputes clientY
    scroller.scrollTop = 0
    syncEditRects()
    const dblRestored = anchorMod.restoreNoteViewportSnapshot(scroller, 'edit', dblSnap)
    assert.ok(dblRestored.matchedBlockEl === editP2, 'matches 2nd occurrence of repeated paragraph')
    assert.equal(dblRestored.appliedScrollTop, 1140, 'keeps clicked block at exact reading screen Y (+220px)')
    syncEditRects()
    const dblFocusTarget = anchorMod.computeEditorFocusTarget(dblRestored, dblSnap)
    assert.ok(dblFocusTarget !== null)
    assert.equal(dblFocusTarget.avoidCodeBlockPreview, false)
    assert.equal(dblFocusTarget.point.clientX, 180)
    assert.equal(dblFocusTarget.point.clientY, 350)

    // 3. Double-clicking near top edge (offset=+10px) nudges below sticky toolbar (40+8=48px) and recomputes clientY to match nudged rect
    const topEdgeDblSnap = anchorMod.captureNoteViewportSnapshot(scroller, 'edit')!
    assert.ok(topEdgeDblSnap !== null)
    const nearTopReadDbl = {
      ...dblSnap,
      block: {
        ...dblSnap.block!,
        offsetFromVisibleTop: 10,
      },
    }
    scroller.scrollTop = 0
    syncEditRects()
    const nudgedRestored = anchorMod.restoreNoteViewportSnapshot(scroller, 'edit', nearTopReadDbl)
    assert.equal(nudgedRestored.appliedScrollTop, 1312, 'nudges top-edge clicked block down to clear 40px toolbar + 8px padding')
    syncEditRects()
    const nudgedFocus = anchorMod.computeEditorFocusTarget(nudgedRestored, nearTopReadDbl)
    assert.ok(nudgedFocus !== null)
    assert.equal(nudgedFocus.point.clientY, 100 + 48 + 30, 'recomputes clientY from post-nudge block rect')

    // 4. Editing -> Reading exit reverses sticky toolbar compensation cleanly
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
    assert.equal(backToRead.appliedScrollTop, 900, 'restores original reading scrollTop without sticky toolbar drift')

    // --- Part B: End-to-end NotesLibraryScreen integration with deferred editor hydration ---
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const focusCalls: Array<
      | { kind: 'focus'; pos?: 'start' | 'end' }
      | { kind: 'focusAtPoint'; clientX: number; clientY: number; avoidCodeBlockPreview?: boolean }
    > = []
    const editorCounters = { mounts: 0, destroys: 0, focusCalls }
    const baseLoader = createDomWysiwygLoader(editorCounters)
    let editorGate: ReturnType<typeof createDeferred<void>> | null = null
    const gatedLoader: MarkdownEditorLoader = {
      reset: () => baseLoader.reset(),
      load: async () => {
        if (editorGate !== null) {
          const gate = editorGate
          editorGate = null
          await gate.promise
        }
        return await baseLoader.load()
      },
    }

    const longBody = Array.from({ length: 18 }, (_, i) => `Section ${i + 1} paragraph content for long reading.`).join('\n\n')
    const noteStore = structuredClone(SAMPLE_NOTES)
    const notePath = 'inbox/2026-04/20260412-1030-idea.md'
    noteStore[notePath] = {
      ...noteStore[notePath]!,
      content: longBody,
      ...noteLineMeta(longBody),
      sha256: 'sha-long-1',
    }

    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      editorLoader: gatedLoader,
      onAction: async (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const content = String(input['content'] ?? '')
          noteStore[notePath] = { ...noteStore[notePath]!, content, sha256: 'sha-long-2' }
          return { path: notePath, content, sha256: 'sha-long-2', modifiedAt: MODIFIED_IDEA_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: notePath })
    try {
      const { stageHost } = mounted
      const readerBody = stageHost.querySelector('.notes-reader-body') as HTMLDivElement
      const paper = stageHost.querySelector('.notes-reader-paper') as HTMLDivElement
      assert.ok(readerBody !== null && paper !== null)
      Object.defineProperty(readerBody, 'clientHeight', { configurable: true, value: 500 })
      Object.defineProperty(readerBody, 'scrollHeight', { configurable: true, value: 2500 })
      mockRect(readerBody, 40, 500, 0, 760)

      // 1. Scroll down to 1000px and click Edit while Milkdown load is gated:
      //    minHeight must hold pre-switch height and scrollTop must stay at 1000 during loading!
      readerBody.scrollTop = 1000
      const loadGate = createDeferred<void>()
      editorGate = loadGate
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      assert.equal(paper.style.minHeight, '2500px', 'temporary minHeight prevents scroll collapse while Milkdown hydrates')
      assert.equal(readerBody.scrollTop, 1000, 'scrollTop stays preserved while editor is loading')

      // Resolve Milkdown loader -> minHeight releases, scrollTop preserved, focusAtPoint used with avoidCodeBlockPreview=true
      await act(async () => {
        loadGate.resolve()
      })
      await waitForProseMirror(stageHost)
      assert.equal(paper.style.minHeight, '', 'minHeight lock releases once editor is ready')
      assert.equal(readerBody.scrollTop, 1000, 'scrollTop stays at reading position after editor hydration')
      assert.equal(focusCalls.length, 1)
      assert.equal(focusCalls[0]!.kind, 'focusAtPoint')
      if (focusCalls[0]!.kind === 'focusAtPoint') {
        assert.equal(focusCalls[0]!.avoidCodeBlockPreview, true)
      }

      // 2. Click Done -> returns to reading mode and keeps scroll position
      readerBody.scrollTop = 1200
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)
      assert.equal(readerBody.scrollTop, 1200, 'exiting edit mode preserves current scroll position')

      // 3. At top of note (scrollTop=0), clicking Edit uses focus('start') fast path
      focusCalls.length = 0
      readerBody.scrollTop = 0
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.equal(focusCalls.length, 1)
      assert.deepEqual(focusCalls[0], { kind: 'focus', pos: 'start' })

      // Return to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await waitForCondition(() => stageHost.querySelector('.notes-reader-prose-host') !== null)

      // 4. Double-clicking a prose paragraph focuses at the clicked point with avoidCodeBlockPreview=false
      focusCalls.length = 0
      readerBody.scrollTop = 600
      const mdBody = stageHost.querySelector('.notes-reader-prose-host .notes-markdown-body') as HTMLElement
      assert.ok(mdBody !== null)
      const targetPara = document.createElement('p')
      targetPara.textContent = 'Section 6 paragraph content for long reading.'
      mdBody.appendChild(targetPara)
      mockRect(targetPara, 220, 40, 24, 680)
      await act(async () => {
        targetPara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 210, clientY: 240 }))
      })
      await waitForProseMirror(stageHost)
      assert.equal(focusCalls.length, 1)
      assert.equal(focusCalls[0]!.kind, 'focusAtPoint')
      if (focusCalls[0]!.kind === 'focusAtPoint') {
        assert.equal(focusCalls[0]!.clientX, 210)
        assert.equal(focusCalls[0]!.avoidCodeBlockPreview, false)
      }

      // 5. Double-clicking title still focuses title textarea instead of body focusAtPoint
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      focusCalls.length = 0
      const titleHeading = stageHost.querySelector('h1.notes-doc-title') as HTMLHeadingElement
      await act(async () => {
        titleHeading.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      assert.ok(titleInput !== null)
      assert.ok(document.activeElement === titleInput, 'double-clicking title must keep focus on title input')
      assert.equal(focusCalls.length, 0, 'title edit must not steal focus to body')
    } finally {
      mounted.unmount()
    }
  })

})
