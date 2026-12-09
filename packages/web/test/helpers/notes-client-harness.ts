/**
 * Shared DOM harness, fixtures, and deterministic WYSIWYG loader for `builtin:notes` client tests.
 */
import assert from 'node:assert/strict'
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
} from './builtin-clients.js'
import { flushMacrotask, waitForCondition } from './dom-harness.js'

export const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

export const TIMEOUT = { timeout: 60_000 } as const
export const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
export const NOTES_UI_STATE_OWNER = 'plugin:builtin:notes'

export interface NotesClientComponents {
  NotesLibraryScreen: (
    p: Partial<ScreenProps> & {
      inlineDrawer?: boolean
      editorLoader?: MarkdownEditorLoader
      autoSaveDelayMs?: number
    },
  ) => React.ReactElement
}

export function createDeferred<T = void>(): {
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
export function createDomWysiwygLoader(counters?: { mounts: number; destroys: number }): MarkdownEditorLoader {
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
          pm.setAttribute('data-markdown', md)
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

        const onTestSetMarkdown = (ev: Event): void => {
          const detail = (ev as CustomEvent<string>).detail
          if (typeof detail === 'string') {
            mutate(detail)
          }
        }

        pm.addEventListener('keydown', onKeyDown)
        pm.addEventListener('click', onClick)
        pm.addEventListener('test:set-markdown', onTestSetMarkdown)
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
          opts.onCursorContextChange?.({
            textBeforeCursor: currentMd,
            isAtDocStart: currentMd.length === 0,
            isAtDocEnd: true,
            inStructuredBlock: false,
          })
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
            pm.removeEventListener('test:set-markdown', onTestSetMarkdown)
            pm.remove()
          },
        }
      },
    }),
  }
}

export function makeNotesConv(id: number, profileId = 'notes'): ConversationSummary {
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

export function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find((b) => (b.textContent ?? '').includes(text))
  assert.ok(
    found !== undefined,
    `Expected button containing "${text}", got: ${buttons.map((b) => b.textContent).join(' | ')}`,
  )
  return found
}

export function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLTextAreaElement.value setter required')
  setter.call(textarea, value)
  textarea.dispatchEvent(new Event('input', { bubbles: true }))
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement.value setter required')
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

export function formatExpectedLocalMinute(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatExpectedShortDate(ms: number): string {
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

export async function openDropdownMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }),
    )
  })
  await act(async () => {})
}

export async function clickMenuItemByText(scope: ParentNode, text: string): Promise<void> {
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

/**
 * Enter note edit mode via the note `...` menu item — the reading-mode entry that works for
 * touch as well as mouse (TabStrip tab menu in library mode, topbar "Note actions" in a
 * Document Tab). No standalone Edit button exists outside the menu.
 */
export async function enterNoteEdit(scope: ParentNode, editText = 'Edit'): Promise<void> {
  const trigger =
    scope.querySelector<HTMLElement>('.notes-tabstrip .helmx-tab-strip-menu-btn') ??
    scope.querySelector<HTMLElement>('button[aria-label="Note actions"]')
  assert.ok(trigger !== null, 'Expected the note `...` menu trigger')
  await openDropdownMenu(trigger)
  const menuId = trigger.getAttribute('aria-controls')
  const menu = menuId !== null && menuId !== '' ? document.getElementById(menuId) : null
  assert.ok(menu !== null, 'Opened note `...` menu must be linked via aria-controls')
  await clickMenuItemByText(menu, editText)
}

export async function waitForProseMirror(host: ParentNode): Promise<HTMLElement> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const pm = host.querySelector('.helmx-md-host .ProseMirror') as HTMLElement | null
    if (pm !== null) return pm
    await flushMacrotask()
    await act(async () => {})
  }
  assert.fail('Timed out waiting for Headless Milkdown .ProseMirror to mount')
}

export function getWysiwygBody(host: ParentNode): string {
  const pm = host.querySelector('.helmx-md-host .ProseMirror') as HTMLElement | null
  assert.ok(pm !== null, 'expected .helmx-md-host .ProseMirror')
  return pm.getAttribute('data-markdown') ?? ''
}

export async function setWysiwygBody(host: ParentNode, nextMarkdown: string): Promise<void> {
  const pm = host.querySelector('.helmx-md-host .ProseMirror') as HTMLElement | null
  assert.ok(pm !== null, 'expected .helmx-md-host .ProseMirror')
  await act(async () => {
    pm.dispatchEvent(new CustomEvent('test:set-markdown', { detail: nextMarkdown }))
  })
  await act(async () => {})
}

export function TestResolvedImage({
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
export function TestMarkdownView({ text, className, onLinkClick, resolveImage }: MarkdownViewProps): React.ReactElement {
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

export const MODIFIED_OVERVIEW_MS = Date.parse('2026-04-15T14:20:00Z')
export const MODIFIED_IDEA_MS = Date.parse('2026-04-14T09:45:00Z')
export const CAPTURED_IDEA_ISO = '2026-03-01T08:15:00Z'
export const MODIFIED_LINKED_MS = Date.parse('2026-04-13T11:10:00Z')
export const MODIFIED_BOOK_MS = Date.parse('2026-04-11T08:00:00Z')

export const SAMPLE_INDEX = {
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

export interface SampleNoteFixture {
  path: string
  title: string
  content: string
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
  tags: string[]
  capturedAt?: string
  extraFields?: Array<{ key: string; value?: string; items?: string[] }>
  modifiedAt: number
  size: number
  sha256: string
}

export function noteLineMeta(content: string): {
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
} {
  if (content === '') return { totalLines: 0, startLine: 0, endLine: 0, hasMore: false }
  const normalized = content.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (normalized.endsWith('\n')) lines.pop()
  const totalLines = lines.length
  return { totalLines, startLine: totalLines === 0 ? 0 : 1, endLine: totalLines, hasMore: false }
}

const IDEA_CONTENT =
  '---\ntitle: "Quick Architecture Idea"\ntags: ["arch", "helmx"]\n---\n\nSeparate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.'
const BOOK_CONTENT = '# Reading Clipping\n\nShort quote worth revisiting later.'
const OVERVIEW_CONTENT = '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).'
const LINKED_CONTENT = '# Linked Guide\n\nArrived via relative Markdown link.'

export const SAMPLE_NOTES: Record<string, SampleNoteFixture> = {
  'inbox/2026-04/20260412-1030-idea.md': {
    path: 'inbox/2026-04/20260412-1030-idea.md',
    title: 'Quick Architecture Idea',
    content: IDEA_CONTENT,
    ...noteLineMeta(IDEA_CONTENT),
    tags: ['arch', 'helmx'],
    capturedAt: CAPTURED_IDEA_ISO,
    modifiedAt: MODIFIED_IDEA_MS,
    size: 240,
    sha256: 'sha-idea-1',
  },
  'inbox/2026-04/20260411-0800-book.md': {
    path: 'inbox/2026-04/20260411-0800-book.md',
    title: 'Reading Clipping',
    content: BOOK_CONTENT,
    ...noteLineMeta(BOOK_CONTENT),
    tags: ['reading'],
    capturedAt: '2026-04-11T08:00:00Z',
    modifiedAt: MODIFIED_BOOK_MS,
    size: 120,
    sha256: 'sha-book-1',
  },
  'topics/overview.md': {
    path: 'topics/overview.md',
    title: 'Vault Overview',
    content: OVERVIEW_CONTENT,
    ...noteLineMeta(OVERVIEW_CONTENT),
    tags: ['guide'],
    modifiedAt: MODIFIED_OVERVIEW_MS,
    size: 180,
    sha256: 'sha-overview-1',
  },
  'topics/linked.md': {
    path: 'topics/linked.md',
    title: 'Linked Guide',
    content: LINKED_CONTENT,
    ...noteLineMeta(LINKED_CONTENT),
    tags: ['guide'],
    modifiedAt: MODIFIED_LINKED_MS,
    size: 90,
    sha256: 'sha-linked-1',
  },
}


export function getNotesComponents(): NotesClientComponents {
  return components
}

export async function loadNotesComponents(): Promise<NotesClientComponents> {
  mountSharedPluginNamespaces()
  const mod = await importBuiltinClientModule('builtin:notes', 'screen.tsx')
  components = {
    NotesLibraryScreen: mod['NotesLibraryScreen'] as NotesClientComponents['NotesLibraryScreen'],
  }
  return components
}

export function createHarness(options: {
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
      name: { en: 'Notes', 'zh-CN': '笔记' },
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
    openScreen: (target, options) => port.openTarget(target, options),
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
