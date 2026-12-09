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
  waitForProseMirror,
  switchEditorMode,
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

  test('WYSIWYG editor integration: inline frontmatter title Input, single rawRecord preview, Mod+S single-fire save preserving extraFields & rawRecord, and unclosed YAML guard', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const richContent = [
      '---',
      'title: "Quick Architecture Idea"',
      'tags: ["arch", "helmx"]',
      'source: "https://helmx.dev/design"',
      '---',
      '',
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
        extraFields: [{ key: 'source', value: 'https://helmx.dev/design' }],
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
            title: 'Refined Architecture Idea',
            sha256: 'sha-idea-saved',
          }
          return { path: p, content, sha256: 'sha-idea-saved', modifiedAt: MODIFIED_IDEA_MS + 1000, size: content.length }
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

      // `### 原始记录` rendered ONCE inside NoteWysiwygEditor
      assert.equal(stageHost.querySelectorAll('.notes-raw-record-toggle').length, 0)
      assert.equal(stageHost.querySelectorAll('.notes-wysiwyg-raw-toggle').length, 1)
      await act(async () => {
        ;(stageHost.querySelector('.notes-wysiwyg-raw-toggle') as HTMLButtonElement).click()
      })
      assert.ok((stageHost.textContent ?? '').includes('Original spoken ramble verbatim.'))

      // Switching WYSIWYG -> Source -> WYSIWYG before edits keeps isDirty false & hides inline title input in Source mode
      await switchEditorMode(stageHost, 'Source')
      assert.ok(stageHost.querySelector('textarea.notes-wysiwyg-title-input') === null, 'Source mode must hide WYSIWYG title input')
      const sourceTextarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      assert.equal(sourceTextarea.value, richContent)
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null)

      // Unclosed YAML blocks switching back to WYSIWYG
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Broken YAML\n\nBody text')
      })
      await switchEditorMode(stageHost, 'WYSIWYG')
      assert.ok(stageHost.querySelector('textarea.helmx-md-source-textarea') !== null)
      assert.ok((stageHost.textContent ?? '').includes('Unclosed YAML frontmatter'))

      // Restoring valid content clears warning and allows WYSIWYG again
      await act(async () => {
        setTextareaValue(sourceTextarea, richContent)
      })
      assert.equal((stageHost.textContent ?? '').includes('Unclosed YAML frontmatter'), false)
      await switchEditorMode(stageHost, 'WYSIWYG')
      const pmRestored = await waitForProseMirror(stageHost)

      // Bold toolbar button + Heading button + frameless title Input + Mod+S single-fire save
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

      await act(async () => {
        pmRestored.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saveCalls.length, 1)
      const savedContent = String(saveCalls[0]!.input['content'] ?? '')
      assert.ok(savedContent.includes('title: "Refined Architecture Idea"'))
      assert.ok(savedContent.includes('source: "https://helmx.dev/design"'))
      assert.ok(savedContent.includes('**Separate mechanism from policy cleanly.**'))
      assert.ok(savedContent.endsWith('---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.'))
      assert.ok(
        (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'),
        'Mod+S saves immediately while remaining in edit mode',
      )
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null, 'Mod+S must stay in edit mode')
      assert.ok(pm !== null)
    } finally {
      mounted.unmount()
    }
  })

  test('Server-normalized save content is adopted by the session draft so the next save never re-persists a duplicate title H1', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    // Legacy-style note: frontmatter title + an identical leading H1 in the body.
    const dupContent = '---\ntitle: "Dup Draft"\n---\n\n# Dup Draft\n\nBody before edit.'
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/dup.md': {
        path: 'topics/dup.md',
        title: 'Dup Draft',
        content: dupContent,
        ...noteLineMeta(dupContent),
        tags: [],
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: dupContent.length,
        sha256: 'sha-dup-1',
      },
    }
    const customIndex = {
      ...structuredClone(SAMPLE_INDEX),
      notes: [
        ...structuredClone(SAMPLE_INDEX.notes),
        { path: 'topics/dup.md', title: 'Dup Draft', excerpt: 'Body before edit.', tags: [], modifiedAt: MODIFIED_OVERVIEW_MS, size: dupContent.length, folder: 'topics' },
      ],
    }
    let saveSeq = 0
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(customIndex)
        if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
        if (actionId === 'save') {
          const p = String(input['path'] ?? '')
          const raw = String(input['content'] ?? '')
          // Server-side title-source normalization: drop the first body H1 equal to the frontmatter title.
          const fmTitle = /\ntitle: "([^"]*)"/.exec(raw)?.[1]
          const normalized =
            fmTitle !== undefined && fmTitle !== ''
              ? raw.replace(/\n\n# [^\n]*\n\n/, (m) => (m.includes(`# ${fmTitle}`) ? '\n\n' : m))
              : raw
          const sha = `sha-dup-${++saveSeq}`
          noteStore[p] = { ...noteStore[p]!, content: normalized, ...noteLineMeta(normalized), sha256: sha }
          return { path: p, content: normalized, sha256: sha, modifiedAt: MODIFIED_OVERVIEW_MS + saveSeq * 1000, size: normalized.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/dup.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await switchEditorMode(stageHost, 'Source')
      const editor = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(editor, '---\ntitle: "Dup Draft"\n---\n\n# Dup Draft\n\nBody after edit.')
      })
      await act(async () => {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})

      // Save #1 sent the raw draft (with the duplicate H1); the server normalized it.
      const saves = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saves.length, 1)
      assert.ok(String(saves[0]!.input['content']).includes('# Dup Draft'), 'first save still carries the duplicate H1')

      // The session adopted the server-normalized content: draft no longer contains the duplicate H1...
      // (`Saved` label and the draft replacement land in the same patchSession, so waiting on the label is race-free.)
      await waitForCondition(() => (stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'))
      const draftAfterSave = (stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement).value
      assert.equal(draftAfterSave, '---\ntitle: "Dup Draft"\n---\n\nBody after edit.', 'draft must be replaced by the normalized server content')
      assert.equal((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saved'), true)

      // ...so the next save never writes the duplicate H1 back.
      await act(async () => {
        setTextareaValue(stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement, '---\ntitle: "Dup Draft"\n---\n\nBody after edit. More.')
      })
      await act(async () => {
        ;(stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement).dispatchEvent(
          new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }),
        )
      })
      await flushMacrotask()
      await act(async () => {})
      const saves2 = harness.logs.actions.filter((a) => a.actionId === 'save')
      assert.equal(saves2.length, 2)
      assert.equal(
        String(saves2[1]!.input['content']),
        '---\ntitle: "Dup Draft"\n---\n\nBody after edit. More.',
        'second save must not re-persist the duplicate H1',
      )
    } finally {
      mounted.unmount()
    }
  })

  test('Lossless edit boundary for notes without frontmatter title', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const plainContent = 'Just a raw plain note without frontmatter or H1.'
    const customNotes: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/plain.md': {
        path: 'topics/plain.md',
        title: 'plain',
        content: plainContent,
        ...noteLineMeta(plainContent),
        tags: [],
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
          tags: [],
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
        return {}
      },
    })

    // 1. Note starting with `# Linked Guide` (no frontmatter): omits both title input & fallback title; saves without injecting YAML!
    const mountedH1 = await harness.mount({ path: 'topics/linked.md' })
    try {
      const { stageHost } = mountedH1
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('textarea.notes-wysiwyg-title-input') === null)
      assert.ok(stageHost.querySelector('.notes-wysiwyg-fallback-title') === null)

      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const savedH1 = String(harness.logs.actions.find((a) => a.actionId === 'save')!.input['content'] ?? '')
      assert.equal(savedH1.startsWith('---'), false, 'must NOT inject YAML frontmatter when editing non-frontmatter note')
    } finally {
      mountedH1.unmount()
    }

    // 2. Plain note without frontmatter and without `# H1`: renders full-size editable title textarea (zero fallback-title);
    //    body-only edits remain lossless without injecting YAML, while explicitly editing the title creates frontmatter `title:`!
    const mountedPlain = await harness.mount({ path: 'topics/plain.md' })
    try {
      const { stageHost } = mountedPlain
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('.notes-wysiwyg-fallback-title') === null, 'small read-only fallback title must be removed')
      const plainTitleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement | null
      assert.ok(plainTitleInput !== null && plainTitleInput.value === 'plain', 'plain note must show editable title pre-filled with fallback title')

      const boldBtn = stageHost.querySelector('button[aria-label="Bold"]') as HTMLButtonElement
      await act(async () => {
        boldBtn.click()
      })
      await act(async () => {
        buttonByText(stageHost, 'Done').click()
      })
      await flushMacrotask()
      await act(async () => {})
      const saveCalls = harness.logs.actions.filter((a) => a.actionId === 'save')
      const savedPlain = String(saveCalls[1]!.input['content'] ?? '')
      assert.equal(savedPlain.startsWith('---'), false, 'body-only edit must NOT inject YAML frontmatter into plain note')

      // Explicitly editing the title of the plain note (via double-click on reading title) persists frontmatter `title:` cleanly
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
      const saveCallsAfterRename = harness.logs.actions.filter((a) => a.actionId === 'save')
      const savedRenamed = String(saveCallsAfterRename[2]!.input['content'] ?? '')
      assert.ok(savedRenamed.startsWith('---\ntitle: "Renamed Plain Note"\n---\n\n'), 'editing title on plain note must write frontmatter title')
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

      // 2. Make draft dirty, then Mod+Click -> opens linked note in a new tab WITHOUT losing dirty overview draft!
      await switchEditorMode(stageHost, 'Source')
      const textarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(textarea, '# Vault Overview\n\nModified draft with [Linked Guide](./linked.md).')
      })
      await switchEditorMode(stageHost, 'WYSIWYG')
      const pmDirty = await waitForProseMirror(stageHost)
      const dirtyLink = [...pmDirty.querySelectorAll('a')].find((a) => a.getAttribute('href') === './linked.md')!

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
      assert.equal(fallbackTextarea.value, SAMPLE_NOTES['topics/overview.md']!.content)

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
      assert.equal(saveCalls[0]!.input['content'], '# Fallback Edited Overview\n\nSaved cleanly from fallback source mode.')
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
      tags: SAMPLE_INDEX.tags,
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

      // Entering Edit mode disables Ask AI and Reload from disk in unified TabStrip `...` menu
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await openDropdownMenu(stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement)
      const editMenuItems = [...document.body.querySelectorAll('[role="menuitem"]')] as HTMLElement[]
      const editAskItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Ask AI'))
      const editReloadItem = editMenuItems.find((el) => (el.textContent ?? '').includes('Reload from disk'))
      assert.ok(editAskItem !== undefined && editAskItem.getAttribute('aria-disabled') === 'true', 'Ask AI menu item must be disabled in edit mode')
      assert.ok(editReloadItem !== undefined && editReloadItem.getAttribute('aria-disabled') === 'true', 'Reload menu item must be disabled in edit mode')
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

      // 1. Pressing `a` in reading mode without selection opens Notes Assistant with whole-note ref
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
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
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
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

      // 2. Pressing `e` in reading mode enters edit mode & focuses body editor
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
      })
      const pm = await waitForProseMirror(stageHost)
      await waitForCondition(() => document.activeElement === pm)
      assert.ok(document.activeElement === pm, 'pressing E must focus WYSIWYG body editor')

      // While editing, pressing `n` or `a` inside editor must NOT hijack typing
      await act(async () => {
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
        pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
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

      // 3. Pressing `n` in reading mode (or list mode) creates a new note, enters edit mode, and focuses title input
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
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

      // 3. Open overlay (TabStrip ... DropdownMenu) blocks E/A/N
      const tabMenuTrigger = stageHost.querySelector('.notes-tabstrip .helmx-tab-strip-menu-btn') as HTMLButtonElement
      await openDropdownMenu(tabMenuTrigger)
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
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
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }))
      })
      assert.equal(harness.logs.standbyCalls.length, 0, 'unfocused primary pane must ignore single-key shortcuts')
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'create').length, 0)

      // Move panel focus to primaryPane -> E triggers edit!
      splitPane.removeAttribute('data-helmx-panel-focused')
      primaryPane.setAttribute('data-helmx-panel-focused', 'true')
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }))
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

  test('Auto-save lifecycle: debounced save keeps Milkdown & rawOpen intact, coalesces in-flight edits with fresh sha256, pauses on 409, and flushes on tab switch/close', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const editorCounters = { mounts: 0, destroys: 0 }
    const noteStore = structuredClone(SAMPLE_NOTES)
    const richIdea = [
      '---',
      'title: "Quick Architecture Idea"',
      'tags: ["arch"]',
      '---',
      '',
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

      // Expand `Original record` before auto-save -> must remain expanded across auto-save!
      await act(async () => {
        ;(stageHost.querySelector('.notes-wysiwyg-raw-toggle') as HTMLButtonElement).click()
      })
      assert.ok((stageHost.textContent ?? '').includes('Raw ramble preserved.'))

      // 1. Edit title + body -> debounced auto-save fires automatically, inputs NEVER disabled, Milkdown NOT remounted
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(titleInput, 'Auto Saved Title')
      })
      assert.equal(titleInput.disabled, false)

      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 1)
      await act(async () => {})
      assert.equal(editorCounters.mounts, 1, 'auto-save must not remount Milkdown')
      assert.equal(editorCounters.destroys, 0)
      assert.equal(titleInput.disabled, false, 'title input must never be disabled during/after auto-save')
      assert.ok((stageHost.textContent ?? '').includes('Raw ramble preserved.'), 'rawOpen must stay expanded after auto-save')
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

      // 2. Coalescing in-flight edits: hold save #4 with gate, type again while in flight -> save #5 uses save #4's sha!
      const coalesceGate = createDeferred<void>()
      saveGate = coalesceGate
      await switchEditorMode(stageHost, 'Source')
      const sourceTextarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Coalesce V1"\n---\n\nV1')
      })
      await waitForCondition(() => harness.logs.actions.filter((a) => a.actionId === 'save').length === 4)
      assert.ok((stageHost.querySelector('.notes-autosave-status')?.textContent ?? '').includes('Saving'))

      // Type V2 while save #4 is still in flight
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Coalesce V2"\n---\n\nV2')
      })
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
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Flushed On Switch"\n---\n\nClean body')
      })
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
        (el.textContent ?? '').includes('Flushed On Switch'),
      )!
      await act(async () => {
        ;(ideaTabItem.querySelector('.helmx-tab-strip-trigger') as HTMLButtonElement).click()
      })
      await act(async () => {})

      // 4. 409 conflict pauses auto-save retries and triggers ConfirmDialog if user tries to close conflicted dirty tab
      fail409 = true
      await act(async () => {
        setTextareaValue(sourceTextarea, '---\ntitle: "Conflict Draft"\n---\n\nConflict body')
      })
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
            .find((el) => (el.textContent ?? '').includes('Flushed On Switch'))!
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
      await switchEditorMode(stageHost, 'Source')
      const overviewTa = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(overviewTa, '# Vault Overview\n\nAuto flush before close!')
      })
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

      // 2. Cmd+Enter in Source textarea awaits an in-flight save + coalesced edits before returning to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      await switchEditorMode(stageHost, 'Source')
      const sourceTa = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement

      const inFlightGate = createDeferred<void>()
      holdSave = inFlightGate
      await act(async () => {
        setTextareaValue(sourceTa, '---\ntitle: "Inflight Step 1"\n---\n\nStep 1')
      })
      // Start manual Ctrl+S in flight
      await act(async () => {
        sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true, cancelable: true }))
      })
      // Edit again and immediately press Cmd+Enter while save #2 is in flight
      await act(async () => {
        setTextareaValue(sourceTa, '---\ntitle: "Inflight Step 2"\n---\n\nStep 2')
      })
      await act(async () => {
        sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
      })
      // Still in edit mode until in-flight save finishes
      assert.ok(stageHost.querySelector('h1.notes-doc-title') === null)

      await act(async () => {
        inFlightGate.resolve()
      })
      await waitForCondition(() => stageHost.querySelector('h1.notes-doc-title') !== null)
      assert.equal(saveCount, 3, 'Cmd+Enter must wait for in-flight save + flush latest edit before exiting')
      assert.ok(noteStore['inbox/2026-04/20260412-1030-idea.md']!.content.includes('Inflight Step 2'))

      // 3. Ctrl+Enter in title input: stays in edit mode if save fails, exits once save succeeds
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement
      failSave = true
      await act(async () => {
        setTextareaValue(titleInput, 'Title Failure Check')
      })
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

      // 2) Switch to Source mode, open [[ link completer -> Esc closes completer ONLY and stays in edit mode
      await switchEditorMode(stageHost, 'Source')
      const sourceTa = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(sourceTa, '---\ntitle: "Esc Layered"\n---\n\nSee [[over')
        sourceTa.setSelectionRange(sourceTa.value.length, sourceTa.value.length)
        sourceTa.dispatchEvent(new Event('select', { bubbles: true }))
      })
      await waitForCondition(() => stageHost.querySelector('[data-notes-link-completer="true"]') !== null)
      await act(async () => {
        sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('[data-notes-link-completer="true"]') === null, 'Esc must close [[ link completer')
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'closing [[ completer via Esc must keep editing')

      // 3) Open AI rewrite card via Mod+Shift+R -> Esc from non-input button inside card closes card ONLY, stays in edit mode
      await act(async () => {
        setTextareaValue(sourceTa, '---\ntitle: "Esc Layered"\n---\n\nRewrite target sentence.')
        const start = sourceTa.value.indexOf('Rewrite target sentence.')
        sourceTa.setSelectionRange(start, sourceTa.value.length)
        sourceTa.dispatchEvent(new Event('select', { bubbles: true }))
      })
      await act(async () => {
        sourceTa.dispatchEvent(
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
        sourceTa.dispatchEvent(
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
        sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'failed save on Esc must keep edit mode')
      assert.ok((stageHost.textContent ?? '').includes('esc save rejected'))

      failSave = false
      windowEscCount = 0
      await act(async () => {
        sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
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

  test('Editing UX upgrades: inline tag add/remove, frontmatter-without-title editing, and direct Markdown paste rendering in WYSIWYG', async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const fmNoTitleContent = '---\ntags: ["arch"]\nsource: "manual"\n---\n\nInitial paragraph.'
    const noteStore: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/fm-no-title.md': {
        path: 'topics/fm-no-title.md',
        title: 'fm-no-title',
        content: fmNoTitleContent,
        ...noteLineMeta(fmNoTitleContent),
        tags: ['arch'],
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: fmNoTitleContent.length,
        sha256: 'sha-fm-no-title-1',
      },
    }
    const customIndex = {
      ...structuredClone(SAMPLE_INDEX),
      notes: [
        ...structuredClone(SAMPLE_INDEX.notes),
        {
          path: 'topics/fm-no-title.md',
          title: 'fm-no-title',
          excerpt: 'Initial paragraph.',
          tags: ['arch'],
          modifiedAt: MODIFIED_OVERVIEW_MS,
          size: fmNoTitleContent.length,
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
          noteStore[p] = { ...noteStore[p]!, content, ...noteLineMeta(content), sha256: 'sha-fm-no-title-2' }
          return { path: p, content, sha256: 'sha-fm-no-title-2', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({ path: 'topics/fm-no-title.md' })
    try {
      const { stageHost } = mounted
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      const pm = await waitForProseMirror(stageHost)

      // 1. Frontmatter without `title:` still renders full editable title & existing `#arch` tag
      const titleInput = stageHost.querySelector('textarea.notes-wysiwyg-title-input') as HTMLTextAreaElement | null
      assert.ok(titleInput !== null && titleInput.value === 'fm-no-title')
      await act(async () => {
        setTextareaValue(titleInput, 'Structured Notes UX')
      })

      // 2. Add a new tag `#ux` and remove `#arch` inline in WYSIWYG
      const addTagBtn = stageHost.querySelector('.notes-wysiwyg-tag-add-btn') as HTMLButtonElement | null
      assert.ok(addTagBtn !== null)
      await act(async () => {
        addTagBtn.click()
      })
      const tagInput = stageHost.querySelector('.notes-wysiwyg-tag-input') as HTMLInputElement | null
      assert.ok(tagInput !== null)
      await act(async () => {
        setInputValue(tagInput, 'ux')
      })
      await act(async () => {
        tagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })
      const removeArchBtn = stageHost.querySelector('button[aria-label="Remove tag arch"]') as HTMLButtonElement | null
      assert.ok(removeArchBtn !== null)
      await act(async () => {
        removeArchBtn.click()
      })

      // 3. Paste Markdown directly in WYSIWYG -> renders heading & list nodes immediately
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
      assert.ok(saved.includes('title: "Structured Notes UX"'))
      assert.ok(saved.includes('tags: ["ux"]'))
      assert.ok(saved.includes('source: "manual"'))
      assert.ok(saved.includes('## Pasted Section'))
      assert.ok(saved.includes('**Direct**'))

      // 4. After saving a note with YAML frontmatter, TabStrip `...` menu exposes both Copy full note and Copy raw source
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
        await clickMenuItemByText(document.body, 'Copy full note')
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copied.length, 1)
        assert.ok(copied[0]!.startsWith('# Structured Notes UX\n\n'))
        assert.equal(copied[0]!.includes('source:'), false)

        await openDropdownMenu(tabMenuTrigger)
        await clickMenuItemByText(document.body, 'Copy raw source')
        await flushMacrotask()
        await act(async () => {})
        assert.equal(copied.length, 2)
        assert.ok(copied[1]!.includes('title: "Structured Notes UX"'))
        assert.ok(copied[1]!.includes('tags: ["ux"]'))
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

})
