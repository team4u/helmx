/**
 * `builtin:notes` compiled client TSX interactive DOM tests (`NotesLibraryScreen` Wave 2):
 * - Zero Emoji, zero native `<select>`, zero `<input type="search">`, zero nested `<button>`,
 *   zero `<ScreenToolbar>`, zero `<MasterDetail>`, and SSR `renderToString` safety;
 * - `<Screen sidebar>` Portal takeover: primary screen portals `NotesSidebar` (with subtle
 *   `<SearchBox>` filtering both tree & stream) into host `.sidebar-plugin-slot`, marks nav
 *   buttons with `data-sidebar-nav-close="true"` while keeping `24x24px` folder chevrons
 *   unmarked so mobile drawers stay open when toggling folders; split-pane / standalone
 *   (`useScreenSidebarHosted().hosted === false`) renders a compact "Folders" `<Popover>`
 *   inside the top `<TabStrip>` row;
 * - Multi-Note `<TabStrip variant="panel">` + bounded `<Activity>` keep-alive:
 *   fixed non-closable `__list__` tab reflecting folder scope, single-click preview vs
 *   double-click / Edit pinned promotion, switching away preserves unsaved drafts + live
 *   Milkdown state & Undo/Redo history without confirm dialog, closing dirty tabs prompts
 *   `<ConfirmDialog danger>`, `beforeunload` guard, primary-only `usePersistedState`
 *   persistence (`plugin:builtin:notes` `pinned-tabs`), and safe pruning of deleted notes after `index` refresh;
 * - Hairline quiet-surface stream (mixed `inbox/` + `topics/` sorted by `modifiedAt`,
 *   sibling folder badge drill-down, dynamically folder-scoped pill tags, Show more paging)
 *   and scrolling paper reader (`H1` title, clickable parent folder breadcrumb, `<MonoId>`,
 *   `modifiedAt` + `capturedAt`, `extraFields`, collapsible `Original record`, `<TabStrip trailing>`
 *   Edit/Cancel/Save/Delete controls, CAS save / `409 conflict` / delete, `meta.rev` refresh);
 * - Client Attachments: authenticated `resolveImage` via `VaultAssetBlobCache` (surviving
 *   Read -> Edit switch, strict `assets/`-only boundary, `disposeAll()` on unmount), non-`.md`
 *   link download interception, bottom Attachments strip, WYSIWYG & Source upload via toolbar
 *   paperclip / clipboard paste / drag-and-drop inserting relative Markdown links (never `blob:`),
 *   error notification without broken links, and real Milkdown image NodeView round-trip.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, beforeEach, describe, test } from 'node:test'
import * as React from 'react'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import type {
  ConversationSummary,
  OpenAgentStandbyOptions,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
} from '@helmx/protocol/browser'
import type { MarkdownViewProps, PluginClientHostPort } from '@helmx/plugin-client'
import {
  ScreenHostContext,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  preloadMarkdownEditorRuntime,
  resolveLocalizedText,
  type HelmxLocale,
  type MarkdownEditorActiveState,
  type MarkdownEditorLoader,
  type MarkdownWysiwygEditorInstance,
  type MarkdownWysiwygEditorOptions,
} from '@helmx/ui'
import {
  PluginClientContext,
  PluginClientHostContext,
  ScreenParamsContext,
} from '@helmx/plugin-client'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
const LEGACY_NOTES_TABS_STORAGE_KEY = 'helmx:notes-tabs:v1'
const NOTES_UI_STATE_OWNER = 'plugin:builtin:notes'

function readPersistedPinnedTabs(): string[] {
  const probe = new UiStateStore({ autoBindUnload: false })
  try {
    return probe.get<string[]>({ owner: NOTES_UI_STATE_OWNER, key: 'pinned-tabs' }, [], { tier: 'local' })
  } finally {
    probe.dispose()
  }
}

function seedPersistedPinnedTabs(paths: string[]): void {
  const seed = new UiStateStore({ autoBindUnload: false })
  try {
    seed.set({ owner: NOTES_UI_STATE_OWNER, key: 'pinned-tabs' }, paths, { tier: 'local' })
  } finally {
    seed.dispose()
  }
}

interface NotesClientComponents {
  NotesLibraryScreen: (
    p: Partial<ScreenProps> & {
      inlineDrawer?: boolean
      editorLoader?: MarkdownEditorLoader
      autoSaveDelayMs?: number
    },
  ) => React.ReactElement
}

function createDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let components: NotesClientComponents

/**
 * Deterministic `happy-dom` WYSIWYG runtime fixture (avoids ProseMirror `SelectionReader`
 * background DOM polling intervals while exercising full lifecycle, toolbar commands,
 * undo/redo stack, `insertImage`/`insertLink`, `resolveImageSrc`, link clicks, and `Mod+S`).
 */
function createDomWysiwygLoader(counters?: { mounts: number; destroys: number }): MarkdownEditorLoader {
  const emptyState: MarkdownEditorActiveState = {
    headingLevel: 0,
    bold: false,
    italic: false,
    strike: false,
    inlineCode: false,
    codeBlock: false,
    codeBlockLanguage: '',
    bulletList: false,
    orderedList: false,
    taskList: false,
    blockquote: false,
    linkHref: null,
  }

  return {
    reset: () => {},
    load: async () => ({
      createMarkdownWysiwygEditor: async (opts: MarkdownWysiwygEditorOptions): Promise<MarkdownWysiwygEditorInstance> => {
        if (counters) counters.mounts += 1
        let destroyed = false
        let currentMd = opts.initialMarkdown
        const undoStack: string[] = []
        const redoStack: string[] = []
        let currentState: MarkdownEditorActiveState = { ...emptyState }
        const imgDisposers: Array<() => void> = []

        const pm = document.createElement('div')
        pm.className = 'ProseMirror helmx-md-prosemirror'
        pm.setAttribute('contenteditable', String(opts.editable !== false))
        if (opts.ariaLabel !== undefined) pm.setAttribute('aria-label', opts.ariaLabel)

        const clearImgDisposers = (): void => {
          while (imgDisposers.length > 0) {
            const fn = imgDisposers.pop()!
            fn()
          }
        }

        const renderDomFromMarkdown = (md: string): void => {
          clearImgDisposers()
          pm.replaceChildren()
          const p = document.createElement('p')
          const tokenRe = /(!)?\[([^\]]*)\]\(([^)]+)\)/g
          let lastIdx = 0
          let match: RegExpExecArray | null
          while ((match = tokenRe.exec(md)) !== null) {
            if (match.index > lastIdx) {
              p.appendChild(document.createTextNode(md.slice(lastIdx, match.index)))
            }
            const isImg = match[1] === '!'
            const label = match[2]!
            const target = match[3]!
            if (isImg) {
              const span = document.createElement('span')
              span.className = 'helmx-md-image-wrap'
              span.textContent = label || target
              p.appendChild(span)
              if (opts.resolveImageSrc !== undefined) {
                const ctrl = new AbortController()
                imgDisposers.push(() => ctrl.abort())
                void opts.resolveImageSrc(target, ctrl.signal).then((resolved) => {
                  if (destroyed || ctrl.signal.aborted || resolved === null) {
                    resolved?.dispose?.()
                    return
                  }
                  if (resolved.dispose) imgDisposers.push(resolved.dispose)
                  const img = document.createElement('img')
                  img.className = 'helmx-md-image'
                  img.src = resolved.url
                  img.alt = label
                  img.setAttribute('data-raw-src', target)
                  span.replaceChildren(img)
                })
              }
            } else {
              const a = document.createElement('a')
              a.setAttribute('href', target)
              a.textContent = label
              p.appendChild(a)
            }
            lastIdx = match.index + match[0].length
          }
          if (lastIdx < md.length) {
            p.appendChild(document.createTextNode(md.slice(lastIdx)))
          }
          pm.appendChild(p)
        }

        renderDomFromMarkdown(currentMd)

        const onKeyDown = (ev: KeyboardEvent): void => {
          if (destroyed) return
          if (opts.onKeyDown !== undefined) {
            const cursorCtx = {
              textBeforeCursor: currentMd,
              isAtDocStart: currentMd.length === 0,
              isAtDocEnd: true,
              inStructuredBlock: false,
            }
            const handled = opts.onKeyDown(ev, cursorCtx)
            if (handled === true || ev.defaultPrevented) {
              return
            }
          }
          if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
            ev.preventDefault()
            ev.stopPropagation()
            opts.onSave?.()
          }
        }

        const onClick = (ev: MouseEvent): void => {
          if (destroyed) return
          const target = ev.target
          if (!(target instanceof Element)) return
          const anchor = target.closest('a[href]')
          if (anchor instanceof HTMLAnchorElement) {
            const href = anchor.getAttribute('href')
            if (href !== null && href !== '') {
              ev.preventDefault()
              if (ev.metaKey || ev.ctrlKey) {
                opts.onLinkClick?.(href, ev)
              }
            }
          }
        }

        pm.addEventListener('keydown', onKeyDown)
        pm.addEventListener('click', onClick)
        opts.container.replaceChildren(pm)

        const mutate = (
          nextMd: string,
          patchState?: Partial<MarkdownEditorActiveState>,
          recordUndo = true,
        ): void => {
          if (destroyed) return
          if (recordUndo) {
            undoStack.push(currentMd)
            redoStack.length = 0
          }
          currentMd = nextMd
          if (patchState) {
            currentState = { ...currentState, ...patchState }
          }
          renderDomFromMarkdown(currentMd)
          opts.onSelectionChange?.(currentState)
          opts.onUserMarkdownChange(currentMd)
        }

        const noop = (): void => {}
        return {
          toggleHeading: (level: 1 | 2 | 3) => {
            const prefix = `${'#'.repeat(level)} `
            mutate(`${prefix}${currentMd.replace(/^#{1,6}\s+/, '')}`, { headingLevel: level })
          },
          toggleBold: () => {
            const nextBold = !currentState.bold
            mutate(nextBold ? `**${currentMd}**` : currentMd.replace(/^\*\*|\*\*$/g, ''), { bold: nextBold })
          },
          toggleItalic: noop,
          toggleStrike: noop,
          toggleInlineCode: noop,
          insertCodeBlock: noop,
          setCodeBlockLanguage: noop,
          toggleBulletList: noop,
          toggleOrderedList: noop,
          toggleTaskList: noop,
          toggleBlockquote: noop,
          insertHr: noop,
          setLink: (href: string) => {
            const trimmed = href.trim()
            mutate(
              trimmed === '' ? currentMd : `${currentMd} [${trimmed}](${trimmed})`,
              { linkHref: trimmed === '' ? null : trimmed },
            )
          },
          insertImage: (attrs: { src: string; alt?: string; title?: string }) => {
            mutate(`${currentMd}\n\n![${attrs.alt ?? ''}](${attrs.src})`)
          },
          insertLink: (attrs: { href: string; text: string }) => {
            mutate(`${currentMd}\n\n[${attrs.text}](${attrs.href})`)
          },
          insertTable: noop,
          undo: () => {
            const prev = undoStack.pop()
            if (prev === undefined) return
            redoStack.push(currentMd)
            mutate(prev, undefined, false)
          },
          redo: () => {
            const next = redoStack.pop()
            if (next === undefined) return
            undoStack.push(currentMd)
            mutate(next, undefined, false)
          },
          setEditable: (nextEditable: boolean) => {
            pm.setAttribute('contenteditable', String(nextEditable))
          },
          setPlaceholder: noop,
          setHighlightTemplateSlots: noop,
          setCodeBlockLabels: noop,
          refreshCodeBlockPreviews: noop,
          setControlAttributes: (attrs) => {
            if (attrs.ariaLabel !== undefined) pm.setAttribute('aria-label', attrs.ariaLabel)
          },
          setMarkdown: (nextMd: string) => {
            if (destroyed || nextMd === currentMd) return
            currentMd = nextMd
            renderDomFromMarkdown(currentMd)
          },
          applyMarkdownEdit: (nextMd: string) => {
            mutate(nextMd)
          },
          getCursorContext: () => ({
            textBeforeCursor: currentMd,
            isAtDocStart: currentMd.length === 0,
            isAtDocEnd: true,
            inStructuredBlock: false,
          }),
          replaceBeforeCursor: noop,
          insertText: (fragment: string) => {
            mutate(`${currentMd}${fragment}`)
          },
          replaceAllPlainText: (nextText: string) => {
            mutate(nextText)
          },
          focus: () => pm.focus(),
          getActiveState: () => currentState,
          getMarkdown: () => currentMd,
          destroy: () => {
            if (destroyed) return
            destroyed = true
            if (counters) counters.destroys += 1
            clearImgDisposers()
            pm.removeEventListener('keydown', onKeyDown)
            pm.removeEventListener('click', onClick)
            pm.remove()
          },
        }
      },
    }),
  }
}

function makeNotesConv(id: number, profileId = 'notes'): ConversationSummary {
  return {
    id,
    title: 'Notes chat',
    profileId,
    tags: [],
    ownedBy: 'human',
    cwd: '/vault/notes',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text))
  assert.ok(
    found !== undefined,
    `Expected button containing "${text}", got: ${buttons.map((b) => b.textContent).join(' | ')}`,
  )
  return found
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLTextAreaElement.value setter required')
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement.value setter required')
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function formatExpectedLocalMinute(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatExpectedShortDate(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const m = pad(d.getMonth() + 1)
  const day = pad(d.getDate())
  if (d.getFullYear() === now.getFullYear()) {
    return `${m}-${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  return `${d.getFullYear()}-${m}-${day}`
}

async function openDropdownMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
    )
  })
  await act(async () => {})
}

async function clickMenuItemByText(scope: ParentNode, text: string): Promise<void> {
  const items = [...scope.querySelectorAll('[role="menuitem"]')] as HTMLElement[]
  const found = items.find((el) => (el.textContent ?? '').includes(text))
  assert.ok(
    found !== undefined,
    `Expected menuitem containing "${text}", got: ${items.map((el) => el.textContent).join(' | ')}`,
  )
  await act(async () => {
    found.click()
  })
  await act(async () => {})
}

async function waitForProseMirror(host: ParentNode): Promise<HTMLElement> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const pm = host.querySelector('.helmx-md-host .ProseMirror') as HTMLElement | null
    if (pm !== null) return pm
    await flushMacrotask()
    await act(async () => {})
  }
  assert.fail('Timed out waiting for Headless Milkdown .ProseMirror to mount')
}

async function switchEditorMode(host: ParentNode, modeLabel: string): Promise<void> {
  const modeWrap = host.querySelector('.helmx-md-toolbar-mode')
  assert.ok(modeWrap !== null, 'expected .helmx-md-toolbar-mode')
  const btn = buttonByText(modeWrap, modeLabel)
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    btn.click()
  })
  await act(async () => {})
}

function TestResolvedImage({
  src,
  alt,
  resolveImage,
}: {
  src: string
  alt: string
  resolveImage?: MarkdownViewProps['resolveImage']
}): React.ReactElement {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (resolveImage === undefined) return
    const ctrl = new AbortController()
    let disposeFn: (() => void) | undefined
    let active = true
    void resolveImage(src, ctrl.signal).then((res) => {
      if (!active || ctrl.signal.aborted) {
        res?.dispose?.()
        return
      }
      if (res === null) {
        setUrl(null)
        return
      }
      disposeFn = res.dispose
      setUrl(res.url)
    })
    return () => {
      active = false
      ctrl.abort()
      disposeFn?.()
    }
  }, [src, resolveImage])

  if (url === null) {
    return e('span', { className: 'attachment-chip', 'data-unresolved-src': src }, alt || src)
  }
  return e('img', { className: 'test-resolved-md-img', src: url, alt, 'data-raw-src': src })
}

/**
 * Lightweight test MarkdownView that parses inline `![alt](src)` images wired to
 * `resolveImage` AND `[label](href)` links wired to `onLinkClick`.
 */
function TestMarkdownView({ text, className, onLinkClick, resolveImage }: MarkdownViewProps): React.ReactElement {
  const parts: React.ReactNode[] = []
  const tokenRe = /(!)?\[([^\]]*)\]\(([^)]+)\)/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parts.push(text.slice(lastIdx, match.index))
    }
    const isImg = match[1] === '!'
    const label = match[2]!
    const target = match[3]!
    if (isImg) {
      parts.push(
        e(TestResolvedImage, {
          key: `img-${key++}`,
          src: target,
          alt: label,
          resolveImage,
        }),
      )
    } else {
      parts.push(
        e(
          'a',
          {
            key: `link-${key++}`,
            href: target,
            onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => {
              onLinkClick?.(target, ev)
            },
          },
          label,
        ),
      )
    }
    lastIdx = match.index + match[0].length
  }
  if (lastIdx < text.length) {
    parts.push(text.slice(lastIdx))
  }
  return e('div', { className: className ?? 'msg-ai-body' }, ...parts)
}

const MODIFIED_OVERVIEW_MS = Date.parse('2026-04-15T14:20:00Z')
const MODIFIED_IDEA_MS = Date.parse('2026-04-14T09:45:00Z')
const CAPTURED_IDEA_ISO = '2026-03-01T08:15:00Z'
const MODIFIED_LINKED_MS = Date.parse('2026-04-13T11:10:00Z')
const MODIFIED_BOOK_MS = Date.parse('2026-04-11T08:00:00Z')

const SAMPLE_INDEX = {
  vaultDir: '/tmp-vault/notes',
  notes: [
    {
      path: 'topics/overview.md',
      title: 'Vault Overview',
      excerpt: 'Read the linked guide for details.',
      tags: ['guide'],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 180,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260412-1030-idea.md',
      title: 'Quick Architecture Idea',
      excerpt: 'Separate mechanism from policy cleanly.',
      tags: ['arch', 'helmx'],
      capturedAt: CAPTURED_IDEA_ISO,
      modifiedAt: MODIFIED_IDEA_MS,
      size: 240,
      folder: 'inbox/2026-04',
    },
    {
      path: 'topics/linked.md',
      title: 'Linked Guide',
      excerpt: 'Arrived via relative Markdown link.',
      tags: ['guide'],
      modifiedAt: MODIFIED_LINKED_MS,
      size: 90,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260411-0800-book.md',
      title: 'Reading Clipping',
      excerpt: 'Short quote worth revisiting later.',
      tags: ['reading'],
      capturedAt: '2026-04-11T08:00:00Z',
      modifiedAt: MODIFIED_BOOK_MS,
      size: 120,
      folder: 'inbox/2026-04',
    },
  ],
  tree: [
    {
      name: 'inbox',
      path: 'inbox',
      kind: 'dir',
      count: 2,
      children: [
        {
          name: '2026-04',
          path: 'inbox/2026-04',
          kind: 'dir',
          count: 2,
          children: [
            {
              name: '20260411-0800-book.md',
              path: 'inbox/2026-04/20260411-0800-book.md',
              kind: 'file',
              title: 'Reading Clipping',
              modifiedAt: MODIFIED_BOOK_MS,
            },
            {
              name: '20260412-1030-idea.md',
              path: 'inbox/2026-04/20260412-1030-idea.md',
              kind: 'file',
              title: 'Quick Architecture Idea',
              modifiedAt: MODIFIED_IDEA_MS,
            },
          ],
        },
      ],
    },
    {
      name: 'topics',
      path: 'topics',
      kind: 'dir',
      count: 2,
      children: [
        {
          name: 'linked.md',
          path: 'topics/linked.md',
          kind: 'file',
          title: 'Linked Guide',
          modifiedAt: MODIFIED_LINKED_MS,
        },
        {
          name: 'overview.md',
          path: 'topics/overview.md',
          kind: 'file',
          title: 'Vault Overview',
          modifiedAt: MODIFIED_OVERVIEW_MS,
        },
      ],
    },
  ],
  tags: [
    { tag: 'guide', count: 2 },
    { tag: 'arch', count: 1 },
    { tag: 'helmx', count: 1 },
    { tag: 'reading', count: 1 },
  ],
}

const SAMPLE_NOTES: Record<string, {
  path: string
  title: string
  content: string
  body: string
  rawRecord?: string
  tags: string[]
  capturedAt?: string
  extraFields?: Array<{ key: string; value?: string; items?: string[] }>
  modifiedAt: number
  size: number
  sha256: string
}> = {
  'inbox/2026-04/20260412-1030-idea.md': {
    path: 'inbox/2026-04/20260412-1030-idea.md',
    title: 'Quick Architecture Idea',
    content: '---\ntitle: "Quick Architecture Idea"\ntags: ["arch", "helmx"]\n---\n\nSeparate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.',
    body: 'Separate mechanism from policy cleanly.',
    rawRecord: 'Original spoken ramble verbatim.',
    tags: ['arch', 'helmx'],
    capturedAt: CAPTURED_IDEA_ISO,
    modifiedAt: MODIFIED_IDEA_MS,
    size: 240,
    sha256: 'sha-idea-1',
  },
  'inbox/2026-04/20260411-0800-book.md': {
    path: 'inbox/2026-04/20260411-0800-book.md',
    title: 'Reading Clipping',
    content: '# Reading Clipping\n\nShort quote worth revisiting later.',
    body: '# Reading Clipping\n\nShort quote worth revisiting later.',
    tags: ['reading'],
    capturedAt: '2026-04-11T08:00:00Z',
    modifiedAt: MODIFIED_BOOK_MS,
    size: 120,
    sha256: 'sha-book-1',
  },
  'topics/overview.md': {
    path: 'topics/overview.md',
    title: 'Vault Overview',
    content: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    body: '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    tags: ['guide'],
    modifiedAt: MODIFIED_OVERVIEW_MS,
    size: 180,
    sha256: 'sha-overview-1',
  },
  'topics/linked.md': {
    path: 'topics/linked.md',
    title: 'Linked Guide',
    content: '# Linked Guide\n\nArrived via relative Markdown link.',
    body: '# Linked Guide\n\nArrived via relative Markdown link.',
    tags: ['guide'],
    modifiedAt: MODIFIED_LINKED_MS,
    size: 90,
    sha256: 'sha-linked-1',
  },
}

describe('notes-client-interactions', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const mod = await importBuiltinClientModule('builtin:notes', 'screen.tsx')
    components = {
      NotesLibraryScreen: mod['NotesLibraryScreen'] as NotesClientComponents['NotesLibraryScreen'],
    }
  }, TIMEOUT)

  beforeEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
  }, TIMEOUT)

  function createHarness(options: {
    locale?: HelmxLocale
    isSplit?: boolean
    hostedSidebar?: boolean
    strictMode?: boolean
    conversations?: ConversationSummary[]
    editorLoader?: MarkdownEditorLoader
    autoSaveDelayMs?: number
    onAction: (actionId: string, input: Record<string, unknown>) => unknown
    onFetchRoute?: (path: string, init?: RequestInit) => Promise<Response>
  }) {
    const logs = {
      actions: [] as Array<{ actionId: string; input: Record<string, unknown> }>,
      fetches: [] as Array<{ path: string; method: string }>,
      screens: [] as string[],
      splitScreens: [] as string[],
      standbyCalls: [] as Array<{ profileId: string; options?: OpenAgentStandbyOptions }>,
      notices: [] as Array<{ message: string; tone: string }>,
      paramUpdates: [] as Array<{ patch: Record<string, string | undefined>; push?: boolean }>,
      sidebarClaims: [] as Array<{ claimed: boolean; label?: string }>,
      mobileCloses: 0,
    }
    const conversations = options.conversations ?? []
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:notes',
        name: { en: 'Notes', 'zh-CN': '笔记与速记' },
        version: '0.1.0',
        enabled: true,
        builtin: true,
        status: 'active',
      } as unknown as PluginSummary,
    ]
    const noopUnsub = () => () => {}
    const emptyAsks: [] = []
    const pluginsSnapshot = { plugins, screens: [] }
    const docState = { hasValue: false, deleted: false, connected: true, value: undefined }
    const locale = options.locale ?? 'en'

    const fetchRoute = async (routePath: string, init?: RequestInit): Promise<Response> => {
      logs.fetches.push({ path: routePath, method: (init?.method ?? 'GET').toUpperCase() })
      if (options.onFetchRoute !== undefined) {
        return options.onFetchRoute(routePath, init)
      }
      throw new Error(`Unexpected fetchRoute: ${routePath}`)
    }

    const port: PluginClientHostPort = {
      getAuthenticated: () => true,
      subscribeAuthenticated: noopUnsub,
      getTheme: () => 'dark',
      getLocale: () => locale,
      subscribePrefs: noopUnsub,
      getConversations: () => conversations,
      subscribeConversations: noopUnsub,
      getConversationSummary: (id) => conversations.find((c) => c.id === id),
      subscribeConversationSummary: noopUnsub,
      getConversationDetail: () => undefined,
      subscribeConversationDetail: noopUnsub,
      getConversationLive: () => undefined,
      subscribeConversationLive: noopUnsub,
      getConversationPendingAsks: () => emptyAsks,
      subscribeConversationPendingAsks: noopUnsub,
      getLoadError: () => undefined,
      subscribeLoadError: noopUnsub,
      getPluginsSnapshot: () => pluginsSnapshot,
      subscribePlugins: noopUnsub,
      getPluginDocValue: () => undefined,
      subscribePluginDoc: noopUnsub,
      ensurePluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      subscribeSessionDoc: noopUnsub,
      getSessionDocState: () => docState,
      invokePluginAction: async (_pluginId, actionId, input) => {
        const rec = (input ?? {}) as Record<string, unknown>
        logs.actions.push({ actionId, input: rec })
        return options.onAction(actionId, rec)
      },
      fetchPluginRoute: (_pluginId, routePath, init) => fetchRoute(routePath, init),
      submitConversationInput: async () => {},
      openTarget: (target, opts) => {
        if (opts?.split === true) logs.splitScreens.push(target)
        else logs.screens.push(target)
      },
      openAgentStandby: (profileId, opts) => {
        logs.standbyCalls.push({ profileId, ...(opts !== undefined ? { options: opts } : {}) })
      },
      openConversationDrawer: () => {},
      openArtifactPreview: () => {},
      setWorkbenchOpen: () => {},
      setWorkbenchTab: () => {},
      notify: (message, tone) => {
        logs.notices.push({ message, tone })
      },
      loadConversationDetail: () => undefined,
      slots: {
        collectItems: () => [],
        renderItem: () => null,
      },
      markdown: {
        view: TestMarkdownView,
        codeBlock: ({ code }: { code: string }) => e('pre', null, code),
      },
    }

    const ctx: PluginClientContextType = {
      pluginId: 'builtin:notes',
      callAction: (actionId, input) => port.invokePluginAction('builtin:notes', actionId, input),
      fetchRoute,
      submitInput: async () => {},
      openScreen: (target) => port.openTarget(target),
      openSplitScreen: (target) => port.openTarget(target, { split: true }),
      openAgentStandby: (profileId, opts) => port.openAgentStandby(profileId, opts),
      openConversationDrawer: () => {},
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: (message, tone = 'info') => port.notify(message, tone),
      getPluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      theme: 'dark',
      locale,
      translate: (text) => resolveLocalizedText(text, locale),
    }

    const activeEditorLoader = options.editorLoader ?? createDomWysiwygLoader()

    const mount = async (initialParams: Record<string, string> = {}) => {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const sidebarSlot = options.hostedSidebar === true ? document.createElement('div') : null
      if (sidebarSlot !== null) {
        sidebarSlot.className = 'sidebar-plugin-slot'
        sidebarSlot.addEventListener('click', (ev) => {
          const target = ev.target instanceof Element ? ev.target : null
          if (target?.closest('[data-sidebar-nav-close="true"]') !== null) {
            logs.mobileCloses += 1
          }
        })
        host.appendChild(sidebarSlot)
      }
      const stageHost = document.createElement('div')
      stageHost.className = 'test-stage-host'
      host.appendChild(stageHost)

      const root = createRoot(stageHost)
      const uiStateStore = new UiStateStore({ autoBindUnload: false })
      let currentParams = { ...initialParams }
      let rerenderExternal: (() => void) | null = null
      let unmounted = false

      const screenHostValue =
        options.hostedSidebar === true
          ? {
              hosted: true,
              sidebarSlot,
              sidebarPluginId: 'builtin:notes',
              onSidebarClaimChange: (claimed: boolean, label?: string) => {
                logs.sidebarClaims.push({ claimed, ...(label !== undefined ? { label } : {}) })
              },
              closeMobileSidebar: () => {
                logs.mobileCloses += 1
              },
            }
          : { hosted: false }

      function Wrapper() {
        const [params, setParamsState] = useState<Record<string, string>>(initialParams)
        const [, setTick] = useState(0)
        rerenderExternal = () => setTick((n) => n + 1)
        const setParams = (patch: Record<string, string | undefined>, opts?: { push?: boolean }) => {
          logs.paramUpdates.push({ patch, ...(opts?.push !== undefined ? { push: opts.push } : {}) })
          setParamsState((prev) => {
            const next = { ...prev }
            for (const [k, v] of Object.entries(patch)) {
              if (v === undefined || v === '') delete next[k]
              else next[k] = v
            }
            currentParams = next
            return next
          })
        }
        return e(
          UiStateProvider,
          { store: uiStateStore },
          e(
            UiStateScope,
            { owner: NOTES_UI_STATE_OWNER, lockOwner: true },
            e(
              ScreenHostContext.Provider,
              { value: screenHostValue },
              e(
                PluginClientHostContext.Provider,
                { value: port },
                e(
                  PluginClientContext.Provider,
                  { value: ctx },
                  e(
                    ScreenParamsContext.Provider,
                    { value: { isSplit: options.isSplit === true, params, setParams } },
                    e(components.NotesLibraryScreen, {
                      pluginId: 'builtin:notes',
                      screenId: 'library',
                      isSplit: options.isSplit === true,
                      params,
                      setParams,
                      inlineDrawer: true,
                      editorLoader: activeEditorLoader,
                      ...(options.autoSaveDelayMs !== undefined
                        ? { autoSaveDelayMs: options.autoSaveDelayMs }
                        : {}),
                    }),
                  ),
                ),
              ),
            ),
          ),
        )
      }

      await act(async () => {
        root.render(options.strictMode === true ? e(React.StrictMode, null, e(Wrapper)) : e(Wrapper))
      })
      await flushMacrotask()
      await act(async () => {})

      return {
        host,
        stageHost,
        sidebarSlot,
        getParams: () => currentParams,
        rerender: async () => {
          await act(async () => {
            rerenderExternal?.()
          })
          await flushMacrotask()
          await act(async () => {})
        },
        unmount: () => {
          if (unmounted) return
          unmounted = true
          act(() => root.unmount())
          uiStateStore.dispose()
          host.remove()
        },
      }
    }

    return { logs, port, ctx, mount }
  }

  test('Unified stream: zero Emoji/native controls/nested buttons/ScreenToolbar/MasterDetail, on-demand TabStrip, compact dates, relative folder hide, and Tags Popover', TIMEOUT, async () => {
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

  test('Screen sidebar Portal takeover: collapsed-by-default tree, iconless file rows, data-sidebar-nav-close mobile gating, roving arrow nav, and split-pane Folders Popover fallback', TIMEOUT, async () => {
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

  test('Multi-Note TabStrip + Activity keep-alive: on-demand TabStrip, preview vs pinned, switching preserves dirty draft & Undo/Redo, dirty close ConfirmDialog, localStorage primary-only & pruning', TIMEOUT, async () => {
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
          return { path: p, sha256: 'sha-saved-tab', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
        }
        return {}
      },
    })

    const mounted = await harness.mount({})
    try {
      const { stageHost, sidebarSlot } = mounted
      assert.ok(sidebarSlot !== null)
      assert.ok(stageHost.querySelector('.notes-tabstrip') === null, 'TabStrip is hidden before any note opens')

      // 1. Single-click note A opens italic preview tab AND auto-expands its ancestor folder in sidebar
      const overviewCard = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewCard.click()
      })
      await flushMacrotask()
      await act(async () => {})

      let tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(tabItems.length, 2, 'fixed list tab + 1 preview note tab')
      assert.ok(tabItems[1]!.classList.contains('is-preview'), 'single-click opens preview tab')
      assert.equal(mounted.getParams()['path'], 'topics/overview.md')

      // Single-click Linked Guide from auto-expanded sidebar replaces clean preview tab in-place
      const linkedSidebarBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Linked Guide'),
      ) as HTMLButtonElement
      await act(async () => {
        linkedSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})

      tabItems = [...stageHost.querySelectorAll('.helmx-tab-strip-item')]
      assert.equal(tabItems.length, 2, 'single-click replaces existing clean preview slot')
      assert.ok((tabItems[1]!.textContent ?? '').includes('Linked Guide'))
      assert.ok(tabItems[1]!.classList.contains('is-preview'))

      // Double-click on preview tab pins it (`is-preview` cleared) and persists pinned path via UiStateStore
      const linkedTabTrigger = tabItems[1]!.querySelector('.helmx-tab-strip-trigger') as HTMLButtonElement
      await act(async () => {
        linkedTabTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      assert.equal(tabItems[1]!.classList.contains('is-preview'), false, 'double-click pins preview tab')
      assert.deepEqual(readPersistedPinnedTabs(), ['topics/linked.md'])
      assert.equal(window.localStorage.getItem(LEGACY_NOTES_TABS_STORAGE_KEY), null)

      // 2. Single-click Vault Overview now opens a SECOND dynamic tab (preview); clicking Edit pins it
      const overviewSidebarBtn = [...sidebarSlot.querySelectorAll('.notes-tree-file')].find((el) =>
        (el.textContent ?? '').includes('Vault Overview'),
      ) as HTMLButtonElement
      await act(async () => {
        overviewSidebarBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 3)

      // Enter Edit mode on Vault Overview -> auto-pins tab & mounts Milkdown once
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.equal(editorCounters.mounts, 1)
      assert.deepEqual(
        readPersistedPinnedTabs(),
        ['topics/linked.md', 'topics/overview.md'],
      )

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
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)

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
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 2)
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

    // 6. Primary remount restores persisted pinned tabs & prunes deleted paths after index load;
    //    split mount (`isSplit: true`) NEVER reads or overwrites primary persisted tabs!
    seedPersistedPinnedTabs(['topics/overview.md', 'topics/deleted-on-disk.md'])

    const splitHarness = createHarness({
      locale: 'en',
      isSplit: true,
      hostedSidebar: false,
      onAction: (actionId) => (actionId === 'index' ? structuredClone(indexData) : {}),
    })
    const mountedSplit = await splitHarness.mount({})
    try {
      assert.ok(
        mountedSplit.stageHost.querySelector('.notes-tabstrip') === null,
        'split pane must NOT restore primary persisted tabs',
      )
      assert.deepEqual(
        readPersistedPinnedTabs(),
        ['topics/overview.md', 'topics/deleted-on-disk.md'],
        'split pane must NOT overwrite primary persisted tabs',
      )
    } finally {
      mountedSplit.unmount()
    }

    const restoredHarness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      onAction: (actionId) => (actionId === 'index' ? structuredClone(indexData) : {}),
    })
    const mountedRestored = await restoredHarness.mount({})
    try {
      const restoredLabels = [...mountedRestored.stageHost.querySelectorAll('.helmx-tab-strip-item')].map(
        (el) => el.textContent ?? '',
      )
      assert.equal(restoredLabels.length, 2, 'deleted note path must be pruned after index load')
      assert.ok(restoredLabels[1]!.includes('Vault Overview'), 'surviving restored tab title refreshed from index')
      assert.deepEqual(
        readPersistedPinnedTabs(),
        ['topics/overview.md'],
        'pruned tab list persisted back via UiStateStore',
      )
      assert.equal(window.localStorage.getItem(LEGACY_NOTES_TABS_STORAGE_KEY), null)
    } finally {
      mountedRestored.unmount()
    }

    // 7. Pruning after index refresh protects a dirty tab even if removed on disk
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
        2,
        'dirty tab must survive index pruning',
      )
    } finally {
      mountedDirtyPrune.unmount()
    }
  })

  test('Incremental rendering: renders 80 cards initially and loads remaining batch on Show more', TIMEOUT, async () => {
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

    const harness = createHarness({
      locale: 'zh-CN',
      hostedSidebar: true,
      onAction: (actionId) => (actionId === 'index' ? bigIndex : {}),
    })
    const mounted = await harness.mount({})
    try {
      const { stageHost } = mounted
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 80, 'should render initial batch of 80 cards')
      const moreBtn = buttonByText(stageHost, '显示更多 (剩余 15 条)')
      await act(async () => {
        moreBtn.click()
      })
      assert.equal(stageHost.querySelectorAll('.notes-card').length, 95, 'clicking Show more should render all 95 cards')
      assert.ok(stageHost.querySelector('.notes-stream-more') === null, 'Show more button disappears when all cards shown')
    } finally {
      mounted.unmount()
    }
  })

  test('Reader & Editor: minimal paper header, duplicate H1 dedup, clickable reader tags, ... note menu (copy path/reload/delete), collapsible raw record, CAS save & 409 conflict', TIMEOUT, async () => {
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
            body: content,
            sha256: 'sha-idea-2',
          }
          return { path: p, sha256: 'sha-idea-2', modifiedAt: 1775999000000, size: content.length }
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

      // TabStrip trailing renders ONLY Edit in reading mode (Delete lives in document header `...` menu); no <MonoId>
      assert.ok(stageHost.querySelector('.notes-reader-head') === null, 'sticky .notes-reader-head must be removed')
      assert.ok(stageHost.querySelector('.helmx-mono-id') === null, 'document header must omit <MonoId>')
      const tabStripTrailing = stageHost.querySelector('.helmx-tab-strip-trailing')
      assert.ok(tabStripTrailing !== null)
      assert.ok((tabStripTrailing.textContent ?? '').includes('Edit'))
      assert.equal((tabStripTrailing.textContent ?? '').includes('Delete'), false, 'Delete must not appear permanently in TabStrip trailing')
      assert.ok(stageHost.querySelector('h1.notes-doc-title')?.textContent?.includes('Vault Overview'))

      // Leading H1 matching note title is stripped in reading body, while preserved in Source mode!
      const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement
      assert.equal(
        (mdBody.textContent ?? '').includes('# Vault Overview'),
        false,
        'leading duplicate # H1 must be hidden in reading view',
      )
      assert.ok((mdBody.textContent ?? '').includes('See Linked Guide'))

      // Document header `...` menu exposes Ask AI, Copy path, Reload from disk, and Delete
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
        const docMenuTrigger = stageHost.querySelector('.notes-doc-menu-trigger') as HTMLButtonElement | null
        assert.ok(docMenuTrigger !== null)
        await openDropdownMenu(docMenuTrigger)
        const menuItems = [...stageHost.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '')
        assert.ok((menuItems[0] ?? '').includes('Ask AI'), 'Ask AI must be the first item in note actions menu')
        const menuText = menuItems.join(' | ')
        assert.ok(menuText.includes('Copy path'))
        assert.ok(menuText.includes('Reload from disk'))
        assert.ok(menuText.includes('Delete'))
        await clickMenuItemByText(stageHost, 'Copy path')
        await flushMacrotask()
        await act(async () => {})
        assert.deepEqual(copiedValues, ['topics/overview.md'])
        assert.ok(harness.logs.notices.some((n) => n.tone === 'info' && n.message.includes('Copied path')))

        await openDropdownMenu(docMenuTrigger)
        await clickMenuItemByText(stageHost, 'Reload from disk')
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

      // Fixed list tab returns to stream
      const fixedListTrigger = stageHost.querySelector('.helmx-tab-strip-item.is-fixed .helmx-tab-strip-trigger') as HTMLButtonElement
      await act(async () => {
        fixedListTrigger.click()
      })
      await act(async () => {})
      assert.equal(mounted.getParams()['path'], undefined)

      // Open inbox idea note to check compact modifiedAt + cross-day capturedAt + clickable tag + collapsible raw record
      const ideaCardMain = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Quick Architecture Idea'),
      ) as HTMLButtonElement
      await act(async () => {
        ideaCardMain.click()
      })
      await flushMacrotask()
      await act(async () => {})

      const readerMetaText = stageHost.querySelector('.notes-reader-meta')?.textContent ?? ''
      assert.ok(readerMetaText.includes(formatExpectedShortDate(MODIFIED_IDEA_MS)), 'reader shows compact modifiedAt')
      assert.ok(
        readerMetaText.includes(formatExpectedShortDate(Date.parse(CAPTURED_IDEA_ISO))),
        'reader shows cross-day capturedAt separately',
      )
      const readerTimeEl = stageHost.querySelector('.notes-reader-time') as HTMLElement | null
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

      // Edit -> Source -> Cmd/Ctrl+S -> 409 conflict -> Done retry succeeds with expectedSha256 & returns to reading mode
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null, 'WYSIWYG hydration must not mark draft dirty')
      assert.equal(buttonByText(stageHost, 'Done').disabled, false, 'Done button stays enabled when clean')
      await switchEditorMode(stageHost, 'Source')
      assert.ok(stageHost.querySelector('.notes-autosave-status') === null, 'zero-edit mode switch must keep isDirty false')

      const editor = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      await act(async () => {
        setTextareaValue(editor, '# Updated Architecture Idea\n\nEdited body.')
      })
      await act(async () => {
        editor.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }))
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

      // After Save returns to reading mode, Delete inside `...` menu triggers ConfirmDialog danger
      const ideaDocMenu = stageHost.querySelector('.notes-doc-menu-trigger') as HTMLButtonElement | null
      assert.ok(ideaDocMenu !== null)
      await openDropdownMenu(ideaDocMenu)
      await clickMenuItemByText(stageHost, 'Delete')
      assert.ok((stageHost.textContent ?? '').includes('Delete note?'))
      const confirmButtons = [...stageHost.querySelectorAll('button')].filter((b) => (b.textContent ?? '').trim() === 'Delete')
      assert.ok(confirmButtons.length >= 1)
      await act(async () => {
        confirmButtons[confirmButtons.length - 1]!.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(harness.logs.actions.filter((a) => a.actionId === 'delete').length, 1)
      assert.equal(mounted.getParams()['path'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('Client Attachments: reading resolveImage + strict assets/ boundary + non-.md download interception + Attachments strip + WYSIWYG toolbar/paste/drop upload + error handling + unmount revoke', TIMEOUT, async () => {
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
    const attachmentNote = {
      ...SAMPLE_NOTES[attachmentNotePath]!,
      content: [
        '---',
        'title: "Attachment Showcase"',
        'tags: ["arch"]',
        '---',
        '',
        'Diagram: ![Architecture](../../assets/2026-12/arch.png)',
        'Outside: ![Secret](../other/secret.png)',
        'Doc: [Design Spec](../../assets/2026-12/spec.pdf)',
      ].join('\n'),
      body: [
        'Diagram: ![Architecture](../../assets/2026-12/arch.png)',
        'Outside: ![Secret](../other/secret.png)',
        'Doc: [Design Spec](../../assets/2026-12/spec.pdf)',
      ].join('\n'),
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

      // Switch to Source mode to inspect serialized Markdown: all 3 uploaded relative links present, ZERO `blob:` URLs!
      await switchEditorMode(stageHost, 'Source')
      const sourceTextarea = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
      assert.ok(sourceTextarea.value.includes('![diagram.png](../../assets/2026-12/20261203-120001-diagram.png)'))
      assert.ok(sourceTextarea.value.includes('![pasted.png](../../assets/2026-12/20261203-120002-pasted.png)'))
      assert.ok(sourceTextarea.value.includes('[manual.pdf](../../assets/2026-12/20261203-120003-manual.pdf)'))
      assert.equal(sourceTextarea.value.includes('blob:'), false, 'Markdown source must NEVER contain blob: URLs')

      // 8. Upload failure notifies error via ctx.notify WITHOUT inserting any broken link
      const valueBeforeError = sourceTextarea.value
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
      assert.equal(sourceTextarea.value, valueBeforeError, 'failed upload must NOT insert broken link')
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

  test('Auto-search return & cross-folder search rescue', TIMEOUT, async () => {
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

  test('Live meta.rev auto-refresh & split CTA routing: refreshes clean kept-alive notes while preserving open editor & original sha256', TIMEOUT, async () => {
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
              body: serverOverviewBody,
            }
          }
          return structuredClone(SAMPLE_NOTES[p])
        }
        if (actionId === 'save') {
          const content = String(input['content'] ?? '')
          return {
            path: String(input['path'] ?? ''),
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
      await switchEditorMode(stageHost, 'Source')
      const editor = stageHost.querySelector('textarea.helmx-md-source-textarea') as HTMLTextAreaElement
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
      await act(async () => {
        setTextareaValue(editor, 'My unsaved local draft text')
      })
      setBuiltinClientStub({ docs: { meta: { rev: 4 } }, conversations: [notesConv] })
      await mounted.rerender()
      assert.equal(editor.value, 'My unsaved local draft text')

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

  test('Open Notes Assistant CTA: ignores derived @notes subagent and helmx-owned sessions', TIMEOUT, async () => {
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

  test('NoteBodySurface collapses custom extraFields behind Properties toggle and expands KvGrid on click', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 0 } }, conversations: [] })
    const extraNote = {
      path: 'topics/clipping.md',
      title: 'Clipping With Source',
      content: '---\ntitle: Clipping With Source\nsource: https://example.com\n---\n\nBody text.',
      body: 'Body text.',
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

  test('SSR renderToString: renders safely without browser DOM globals', TIMEOUT, () => {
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
          e(components.NotesLibraryScreen, {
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

  test('WYSIWYG editor integration: inline frontmatter title Input, single rawRecord preview, Mod+S single-fire save preserving extraFields & rawRecord, and unclosed YAML guard', TIMEOUT, async () => {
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
          return { path: p, sha256: 'sha-idea-saved', modifiedAt: MODIFIED_IDEA_MS + 1000, size: content.length }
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
      assert.ok(stageHost.querySelector('input.notes-wysiwyg-title-input') === null, 'Source mode must hide WYSIWYG title input')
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

      const titleInput = stageHost.querySelector('input.notes-wysiwyg-title-input') as HTMLInputElement
      await act(async () => {
        setInputValue(titleInput, 'Refined Architecture Idea')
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

  test('Lossless edit boundary for notes without frontmatter title', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const plainContent = 'Just a raw plain note without frontmatter or H1.'
    const customNotes: Record<string, typeof SAMPLE_NOTES[string]> = {
      ...structuredClone(SAMPLE_NOTES),
      'topics/plain.md': {
        path: 'topics/plain.md',
        title: 'plain',
        content: plainContent,
        body: plainContent,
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
          customNotes[p] = { ...customNotes[p]!, content, body: content, sha256: 'sha-saved-no-fm' }
          return { path: p, sha256: 'sha-saved-no-fm', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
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
      assert.ok(stageHost.querySelector('input.notes-wysiwyg-title-input') === null)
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

    // 2. Plain note without frontmatter and without `# H1`: renders quiet read-only fallback title without injecting YAML!
    const mountedPlain = await harness.mount({ path: 'topics/plain.md' })
    try {
      const { stageHost } = mountedPlain
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.ok(stageHost.querySelector('input.notes-wysiwyg-title-input') === null)
      const fallbackTitle = stageHost.querySelector('.notes-wysiwyg-fallback-title')
      assert.ok(fallbackTitle !== null && (fallbackTitle.textContent ?? '').includes('plain'))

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
      assert.equal(savedPlain.startsWith('---'), false, 'must NOT inject YAML frontmatter into plain note')
    } finally {
      mountedPlain.unmount()
    }
  })

  test('WYSIWYG Mod+Click link navigation: plain click edits text without navigating, Mod+Click opens linked tab while keeping dirty draft alive in background tab', TIMEOUT, async () => {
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
      assert.equal(stageHost.querySelectorAll('.helmx-tab-strip-item').length, 3, 'dirty overview tab stays open alongside linked tab')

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

  test('WYSIWYG graceful fallback: loader failure displays warning Callout and falls back to working Source Textarea', TIMEOUT, async () => {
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
          noteStore[p] = { ...noteStore[p]!, content, body: content, sha256: 'sha-fallback-2' }
          return { path: p, sha256: 'sha-fallback-2', modifiedAt: MODIFIED_OVERVIEW_MS + 1000, size: content.length }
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

  test('Real Headless Milkdown createMarkdownWysiwygEditor in happy-dom: image NodeView renders resolved blob URL while keeping pure relative Markdown src, insertImage/insertLink work, and survives StrictMode abort race', TIMEOUT, async () => {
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

  test('StrictMode VaultAssetBlobCache regression: inline image previews resolve in both Reader and WYSIWYG after StrictMode disposeAll() replay and revoke all blob URLs on unmount', TIMEOUT, async () => {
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
    const strictNote = {
      ...SAMPLE_NOTES[notePath]!,
      title: 'StrictMode Image Note',
      content: '---\ntitle: "StrictMode Image Note"\n---\n\n![系统架构图](../../assets/2026-04/arch-demo.png)',
      body: '![系统架构图](../../assets/2026-04/arch-demo.png)',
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

  test('Ask AI shortcut: available in reading mode tabstrip & menu, passes structured fileRefs with special paths/titles, hides while editing, and preserves split=true', TIMEOUT, async () => {
    const specialPath = 'inbox/2026-12/架构 & 方案 (v1) 100%.md'
    const specialNote = {
      path: specialPath,
      title: '架构 [v1]\n草稿',
      content: '# 架构 [v1] 草稿\n\nBody.',
      body: '# 架构 [v1] 草稿\n\nBody.',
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
      // TabStrip trailing Ask AI button
      const askAiBtn = buttonByText(stageHost, 'Ask AI')
      assert.equal(askAiBtn.getAttribute('aria-label'), 'Ask Notes Assistant about this note')
      await act(async () => {
        askAiBtn.click()
      })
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

      // Document `...` menu Ask AI item triggers the same openAgentStandby call
      const docMenuTrigger = stageHost.querySelector('.notes-doc-menu-trigger') as HTMLButtonElement | null
      assert.ok(docMenuTrigger !== null)
      await openDropdownMenu(docMenuTrigger)
      await clickMenuItemByText(stageHost, 'Ask AI')
      assert.equal(harness.logs.standbyCalls.length, 2)
      assert.deepEqual(harness.logs.standbyCalls[1], harness.logs.standbyCalls[0])

      // Entering Edit mode removes Ask AI button (only auto-save status & Done remain)
      await act(async () => {
        buttonByText(stageHost, 'Edit').click()
      })
      await waitForProseMirror(stageHost)
      assert.equal(
        [...stageHost.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Ask AI')),
        false,
        'Ask AI button must be hidden in edit mode to prevent dirty-draft write conflicts',
      )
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
      const zhAskBtn = buttonByText(stageHost, '问 AI')
      assert.equal(zhAskBtn.getAttribute('aria-label'), '携带这篇笔记唤出笔记助手')
      await act(async () => {
        zhAskBtn.click()
      })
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

  test('Single-key shortcuts (N/E/A) + focus hand-off (title Enter -> body) + shortcut tooltips', TIMEOUT, async () => {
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
            body: '',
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
      const askAiBtn = buttonByText(stageHost, 'Ask AI')
      const editBtn = buttonByText(stageHost, 'Edit')
      assert.equal(newNoteBtn.textContent?.trim(), 'New Note')
      assert.equal(askAiBtn.textContent?.trim(), 'Ask AI')
      assert.equal(editBtn.textContent?.trim(), 'Edit')
      assert.ok(newNoteBtn.title.includes('(N)'))
      assert.ok(askAiBtn.title.includes('(A)'))
      assert.ok(editBtn.title.includes('(E)'))

      // 1. Pressing `a` in reading mode opens Notes Assistant with fileRefs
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
      assert.equal(harness.logs.standbyCalls.length, 1)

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
      const titleInput = stageHost.querySelector('input.notes-wysiwyg-title-input') as HTMLInputElement | null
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

  test('Shortcut guardrails: ignores editable targets, modifier chords (Ctrl+A/E/N), overlays, and unfocused split panes', TIMEOUT, async () => {
    setBuiltinClientStub({ docs: { meta: { rev: 1 } }, conversations: [] })
    const harness = createHarness({
      locale: 'en',
      hostedSidebar: true,
      autoSaveDelayMs: 60_000,
      onAction: (actionId, input) => {
        if (actionId === 'index') return structuredClone(SAMPLE_INDEX)
        if (actionId === 'read') return structuredClone(SAMPLE_NOTES[String(input['path'] ?? '')])
        if (actionId === 'create') {
          return {
            path: 'inbox/2026-12/should-not-create.md',
            title: 'Should Not Create',
            content: '---\ntitle: ""\n---\n\n',
            body: '',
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

      // 3. Open overlay (doc ... DropdownMenu) blocks E/A/N
      const docMenuTrigger = stageHost.querySelector('.notes-doc-menu-trigger') as HTMLButtonElement
      await openDropdownMenu(docMenuTrigger)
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

  test('Auto-save lifecycle: debounced save keeps Milkdown & rawOpen intact, coalesces in-flight edits with fresh sha256, pauses on 409, and flushes on tab switch/close', TIMEOUT, async () => {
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
      body: 'First body.',
      rawRecord: 'Raw ramble preserved.',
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
          return { path: p, sha256: sha, modifiedAt: MODIFIED_IDEA_MS + saveSeq * 1000, size: content.length }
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
      const titleInput = stageHost.querySelector('input.notes-wysiwyg-title-input') as HTMLInputElement
      await act(async () => {
        setInputValue(titleInput, 'Auto Saved Title')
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
      const fixedListTrigger = stageHost.querySelector(
        '.helmx-tab-strip-item.is-fixed .helmx-tab-strip-trigger',
      ) as HTMLButtonElement
      await act(async () => {
        fixedListTrigger.click()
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

  test('Ctrl+Enter / Cmd+Enter saves and returns to reading mode across WYSIWYG, Source, and Title (waits for in-flight save, stays in edit on error)', TIMEOUT, async () => {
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
            body: content,
            sha256: `sha-enter-${saveCount}`,
          }
          return { path: p, sha256: `sha-enter-${saveCount}`, modifiedAt: MODIFIED_IDEA_MS + saveCount * 1000, size: content.length }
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
      const titleInput = stageHost.querySelector('input.notes-wysiwyg-title-input') as HTMLInputElement
      failSave = true
      await act(async () => {
        setInputValue(titleInput, 'Title Failure Check')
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
              body: '',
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
            body: '',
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

    const notesDb: Record<
      string,
      {
        path: string
        title: string
        content: string
        body: string
        tags: string[]
        modifiedAt: number
        size: number
        sha256: string
      }
    > = {
      [noteAPath]: {
        path: noteAPath,
        title: 'Guide A',
        content:
          `# Guide A\n\n` +
          `![Solo](../${soloAsset})\n\n` +
          `![SharedSaved](../${sharedSavedAsset})\n\n` +
          `![SharedDraft](../${sharedDraftAsset})`,
        body:
          `# Guide A\n\n` +
          `![Solo](../${soloAsset})\n\n` +
          `![SharedSaved](../${sharedSavedAsset})\n\n` +
          `![SharedDraft](../${sharedDraftAsset})`,
        tags: [],
        modifiedAt: MODIFIED_OVERVIEW_MS,
        size: 160,
        sha256: 'sha-guide-a-1',
      },
      [noteBPath]: {
        path: noteBPath,
        title: 'Draft B',
        content: '# Draft B\n\nInitial text.',
        body: '# Draft B\n\nInitial text.',
        tags: [],
        modifiedAt: MODIFIED_LINKED_MS,
        size: 64,
        sha256: 'sha-draft-b-1',
      },
      [noteCPath]: {
        path: noteCPath,
        title: 'Note C',
        content: `# Note C\n\n![Solo](../${soloAsset})`,
        body: `# Note C\n\n![Solo](../${soloAsset})`,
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
              body: content,
              sha256: nextSha,
            }
          }
          return { path: p, sha256: nextSha, modifiedAt: Date.now(), size: content.length }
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

      // Pin Tab A (`Guide A`) so opening `Draft B` opens a second tab instead of replacing the preview slot
      const initialTabTrigger = [...stageHost.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
        (el.textContent ?? '').includes('Guide A'),
      ) as HTMLButtonElement
      await act(async () => {
        initialTabTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })

      // Open Tab B in edit mode with an unsaved draft referencing `sharedDraftAsset`
      await act(async () => {
        const listTabBtn = stageHost.querySelector('.helmx-tab-strip-item.is-fixed .helmx-tab-strip-trigger') as HTMLButtonElement
        listTabBtn.click()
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
        () => activeSurface().querySelector('.notes-doc-menu-trigger') !== null && deletedAssetCalls.length === 1,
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
      await waitForCondition(() => activeSurface().querySelector('.notes-doc-menu-trigger') !== null)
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
      notesDb[noteAPath] = {
        ...notesDb[noteAPath]!,
        content: `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})`,
        body: `# Guide A\n\n![Solo](../${soloAsset})\n\n![SharedSaved](../${sharedSavedAsset})`,
      }
      // Reload via menu so session reflects updated note body
      const docMenu = activeSurface().querySelector('.notes-doc-menu-trigger') as HTMLButtonElement
      await openDropdownMenu(docMenu)
      await clickMenuItemByText(stageHost, 'Reload from disk')
      await flushMacrotask()
      await act(async () => {})

      listAssetsDeferred = new Promise((resolve) => {
        resolveListAssets = resolve
      })
      await openDropdownMenu(activeSurface().querySelector('.notes-doc-menu-trigger') as HTMLButtonElement)
      await clickMenuItemByText(stageHost, 'Delete')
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
      const fixedListBtn2 = stageHost.querySelector('.helmx-tab-strip-item.is-fixed .helmx-tab-strip-trigger') as HTMLButtonElement
      await act(async () => {
        fixedListBtn2.click()
      })
      const cardC = [...stageHost.querySelectorAll('.notes-card-main')].find((el) =>
        (el.textContent ?? '').includes('Note C'),
      ) as HTMLButtonElement
      await act(async () => {
        cardC.click()
      })
      await flushMacrotask()
      await act(async () => {})
      await openDropdownMenu(activeSurface().querySelector('.notes-doc-menu-trigger') as HTMLButtonElement)
      await clickMenuItemByText(stageHost, 'Delete')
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
    const defaultReadme = {
      path: 'README.md',
      title: 'Default Readme',
      content: '---\ntitle: "Default Readme"\n---\n\nDefault body.',
      body: 'Default body.',
      tags: [],
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 64,
      sha256: 'sha-default-readme',
    }
    const workReadme = {
      path: 'README.md',
      title: 'Work Readme',
      content: '---\ntitle: "Work Readme"\n---\n\nWork body.',
      body: 'Work body.',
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
            return { path: 'README.md', sha256: workReadme.sha256, modifiedAt: Date.now(), size: nextContent.length }
          }
          defaultReadme.content = nextContent
          defaultReadme.sha256 = 'sha-default-readme-2'
          return { path: 'README.md', sha256: defaultReadme.sha256, modifiedAt: Date.now(), size: nextContent.length }
        }
        if (actionId === 'add_vault') {
          addedCalls.push(structuredClone(input))
          const created = {
            id: 'personal',
            label: String(input['label'] ?? 'Personal'),
            path: String(input['path']),
            isDefault: false,
            exists: true,
          }
          vaultsList.push(created)
          return structuredClone(created)
        }
        if (actionId === 'update_vault') {
          updatedCalls.push(structuredClone(input))
          const target = vaultsList.find((v) => v.id === input['id'])!
          target.label = String(input['label'])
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

      // Ask AI from external vault passes canonical `work:README.md` reference + deep link
      await act(async () => {
        buttonByText(stageHost, 'Ask AI').click()
      })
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

  test('Phase 2 Knowledge Hub UI wiring: client.tsx exports, sourceConversation chip, Outline popover, Backlinks, History CAS restore, Inbox Organizer, and double-click prose edit', { timeout: 60_000 }, async () => {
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
    const applyProposalCalls: Array<Record<string, unknown>> = []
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
            body: '## Overview\n\nCore architecture paragraph for reading and editing.\n\n## Details\n\nDetailed design notes.',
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
            sha256: 'sha-restored-v3',
            modifiedAt: Date.now(),
            size: String(input['content'] ?? '').length,
          }
        }
        if (actionId === 'plan_inbox_cleanup') {
          return {
            vault: 'default',
            scannedCount: 1,
            proposals: [
              {
                id: 'move:inbox/2026-04/20260410-1000-idea.md',
                kind: 'move',
                summary: 'Archive Quick Architecture Idea to topics/quick-architecture-idea.md',
                vault: 'default',
                path: 'inbox/2026-04/20260410-1000-idea.md',
                targetVault: 'default',
                targetPath: 'topics/quick-architecture-idea.md',
                expectedSha256: 'sha-idea-1',
                beforeContent: 'Old inbox content',
                newContent: 'Archived topic content',
              },
            ],
          }
        }
        if (actionId === 'apply_proposal') {
          applyProposalCalls.push(structuredClone(input))
          return {
            applied: [
              {
                id: 'move:inbox/2026-04/20260410-1000-idea.md',
                kind: 'move',
                vault: 'default',
                path: 'inbox/2026-04/20260410-1000-idea.md',
                targetVault: 'default',
                targetPath: 'topics/quick-architecture-idea.md',
              },
            ],
            skippedConflicts: [],
            errors: [],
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

      // 2) Compact Outline Popover button renders in reading header (>= 2 headings)
      const outlineBtn = [...stageHost.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Outline'),
      ) as HTMLButtonElement | undefined
      assert.ok(outlineBtn !== undefined, 'Outline Popover trigger button must render for >= 2 headings')

      // 3) Backlinks section renders at bottom of reading view and opens linked note
      const backlinksSection = stageHost.querySelector('.notes-backlinks-section')
      assert.ok(backlinksSection !== null, 'NoteBacklinksSection must render when backlinks exist')
      assert.ok((backlinksSection.textContent ?? '').includes('Mentioned by (1)'))
      assert.ok((backlinksSection.textContent ?? '').includes('Linked Reference'))

      // 4) Document `...` menu contains Version History -> opens NoteHistoryDrawer -> CAS restore via save
      const docMenuTrigger = stageHost.querySelector('.notes-doc-menu-trigger') as HTMLButtonElement | null
      assert.ok(docMenuTrigger !== null)
      await openDropdownMenu(docMenuTrigger)
      await clickMenuItemByText(stageHost, 'Version History')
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

      // 5) Organize Inbox button opens InboxOrganizerDrawer -> plan_inbox_cleanup -> apply_proposal
      const organizeBtn = buttonByText(stageHost, 'Organize Inbox')
      await act(async () => {
        organizeBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok((stageHost.textContent ?? '').includes('Archive Quick Architecture Idea'))
      const applyBtn = buttonByText(stageHost, 'Apply selected')
      await act(async () => {
        applyBtn.click()
      })
      await flushMacrotask()
      await act(async () => {})
      assert.equal(applyProposalCalls.length, 1, 'InboxOrganizerDrawer must invoke apply_proposal')

      // Close organizer drawer before testing double-click prose-to-edit
      const closeDrawerBtn = stageHost.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null
      if (closeDrawerBtn !== null) {
        await act(async () => {
          closeDrawerBtn.click()
        })
      }

      // 6) Double-clicking a reading prose paragraph enters edit mode
      const mdBody = stageHost.querySelector('.notes-markdown-body') as HTMLElement | null
      assert.ok(mdBody !== null, 'reading view must render markdown body')
      const prosePara = document.createElement('p')
      prosePara.textContent = 'Core architecture paragraph for reading and editing.'
      mdBody.appendChild(prosePara)
      await act(async () => {
        prosePara.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      })
      await flushMacrotask()
      await act(async () => {})
      assert.ok(stageHost.querySelector('.notes-editor-wrap') !== null, 'double-clicking prose paragraph must enter edit mode')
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
})
