/**
 * Shared DOM harness, fixtures, and deterministic WYSIWYG loader for `builtin:notes` client tests.
 */
import assert from 'node:assert/strict'
import * as React from 'react'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type {
  CloseScreenOptions,
  ConversationSummary,
  OpenAgentStandbyOptions,
  OpenScreenOptions,
  PluginClientContext as PluginClientContextType,
  PluginSummary,
  ScreenProps,
} from '@helmx/protocol/browser'
import type { MarkdownViewProps, PluginClientHostPort } from '@helmx/plugin-client'
import {
  KeepAliveBoundary,
  ScreenHostContext,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
  type MarkdownEditorActiveState,
  type MarkdownEditorLoader,
  type MarkdownWysiwygEditorInstance,
  type MarkdownWysiwygEditorOptions,
  type ScreenBeforeTabCloseHandler,
  type ScreenHostState,
  type ScreenTabMetaUpdate,
} from '@helmx/ui'
import { PluginClientContext, PluginClientHostContext, ScreenParamsContext } from '@helmx/plugin-client'
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './builtin-clients.js'
import {
  actClick,
  actKey,
  actType,
  buttonByText,
  flushAct,
  flushMacrotask,
  settle,
  typeIntoControl,
  waitForCondition,
} from './dom-harness.js'
import { deferred as createDeferred, makeConversation, makePlugin } from './fixtures.js'

export {
  actClick,
  actKey,
  actType,
  buttonByText,
  createDeferred,
  flushAct,
  flushMacrotask,
  settle,
  waitForCondition,
}

export const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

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

let components: NotesClientComponents

const EMPTY_EDITOR_STATE: MarkdownEditorActiveState = {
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
  table: null,
}

export function createDomWysiwygLoader(counters?: {
  mounts: number
  destroys: number
  focusCalls?: Array<
    | { kind: 'focus'; pos?: 'start' | 'end' }
    | { kind: 'focusAtPoint'; clientX: number; clientY: number; avoidCodeBlockPreview?: boolean }
  >
  focusAtPointResult?: boolean
}): MarkdownEditorLoader {
  return {
    reset: () => {},
    load: async () => ({
      createMarkdownWysiwygEditor: async (opts: MarkdownWysiwygEditorOptions): Promise<MarkdownWysiwygEditorInstance> => {
        if (counters) counters.mounts += 1
        let destroyed = false
        let currentMd = opts.initialMarkdown
        const undoStack: string[] = []
        const redoStack: string[] = []
        let currentState: MarkdownEditorActiveState = { ...EMPTY_EDITOR_STATE }
        const imgDisposers: Array<() => void> = []

        const pm = document.createElement('div')
        pm.className = 'ProseMirror helmx-md-prosemirror'
        pm.setAttribute('contenteditable', String(opts.editable !== false))
        if (opts.ariaLabel !== undefined) pm.setAttribute('aria-label', opts.ariaLabel)
        let currentPlaceholder = opts.placeholder
        const syncPlaceholderAttrs = (md: string): void => {
          if (md === '') pm.setAttribute('data-empty', 'true')
          else pm.removeAttribute('data-empty')
          if (currentPlaceholder && currentPlaceholder !== '') {
            pm.setAttribute('data-placeholder', currentPlaceholder)
          } else {
            pm.removeAttribute('data-placeholder')
          }
        }

        const clearImgDisposers = (): void => {
          while (imgDisposers.length > 0) imgDisposers.pop()!()
        }

        const renderDomFromMarkdown = (md: string): void => {
          pm.setAttribute('data-markdown', md)
          syncPlaceholderAttrs(md)
          clearImgDisposers()
          pm.replaceChildren()
          const p = document.createElement('p')
          const tokenRe = /(!)?\[([^\]]*)\]\(([^)]+)\)/g
          let lastIdx = 0
          let match: RegExpExecArray | null
          while ((match = tokenRe.exec(md)) !== null) {
            if (match.index > lastIdx) p.appendChild(document.createTextNode(md.slice(lastIdx, match.index)))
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
          if (lastIdx < md.length) p.appendChild(document.createTextNode(md.slice(lastIdx)))
          pm.appendChild(p)
        }

        const cursorCtx = () => ({
          textBeforeCursor: currentMd,
          isAtDocStart: currentMd.length === 0,
          isAtDocEnd: true,
          inStructuredBlock: false,
        })

        renderDomFromMarkdown(currentMd)

        const onKeyDown = (ev: KeyboardEvent): void => {
          if (destroyed) return
          if (opts.onKeyDown !== undefined) {
            const handled = opts.onKeyDown(ev, cursorCtx())
            if (handled === true || ev.defaultPrevented) return
          }
          if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
            ev.preventDefault()
            ev.stopPropagation()
            opts.onSave?.()
          }
        }

        const onClick = (ev: MouseEvent): void => {
          if (destroyed || !(ev.target instanceof Element)) return
          const anchor = ev.target.closest('a[href]')
          if (anchor instanceof HTMLAnchorElement) {
            const href = anchor.getAttribute('href')
            if (href) {
              ev.preventDefault()
              if (ev.metaKey || ev.ctrlKey) opts.onLinkClick?.(href, ev)
            }
          }
        }

        const onTestSetMarkdown = (ev: Event): void => {
          const detail = (ev as CustomEvent<string>).detail
          if (typeof detail === 'string') mutate(detail)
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
          if (patchState) currentState = { ...currentState, ...patchState }
          renderDomFromMarkdown(currentMd)
          opts.onSelectionChange?.(currentState)
          opts.onUserMarkdownChange(currentMd)
          opts.onCursorContextChange?.(cursorCtx())
        }

        const noop = (): void => {}
        return {
          toggleHeading: (level: 1 | 2 | 3) =>
            mutate(`${'#'.repeat(level)} ${currentMd.replace(/^#{1,6}\s+/, '')}`, { headingLevel: level }),
          toggleBold: () => {
            const nextBold = !currentState.bold
            mutate(nextBold ? `**${currentMd}**` : currentMd.replace(/^\*\*|\*\*$/g, ''), { bold: nextBold })
          },
          toggleItalic: noop,
          toggleStrike: noop,
          toggleInlineCode: noop,
          insertCodeBlock: noop,
          insertCodeBlockWithLanguagePicker: noop,
          exitCodeBlock: () => false,
          setCodeBlockLanguage: noop,
          toggleBulletList: noop,
          toggleOrderedList: noop,
          toggleTaskList: noop,
          toggleTaskItemChecked: () => false,
          toggleBlockquote: noop,
          insertAlert: noop,
          insertHr: noop,
          setLink: (href: string, linkOpts?: { text?: string; replaceText?: boolean }) => {
            const trimmed = href.trim()
            const label = linkOpts?.text?.trim() || trimmed
            mutate(trimmed === '' ? currentMd : `${currentMd} [${label}](${trimmed})`, {
              linkHref: trimmed === '' ? null : trimmed,
            })
          },
          getLinkContext: () => ({
            href: currentState.linkHref,
            text: '',
            hasSelection: false,
          }),
          getSelectedText: () => '',
          setFindQuery: (params: { query: string; matchCase: boolean }) => {
            if (params.query === '') return { count: 0, activeIndex: -1 }
            const hay = params.matchCase ? currentMd : currentMd.toLowerCase()
            const needle = params.matchCase ? params.query : params.query.toLowerCase()
            let count = 0
            let pos = 0
            while (pos <= hay.length - needle.length) {
              const idx = hay.indexOf(needle, pos)
              if (idx === -1) break
              count += 1
              pos = idx + needle.length
            }
            return { count, activeIndex: count > 0 ? 0 : -1 }
          },
          findNextMatch: () => ({ count: 0, activeIndex: -1 }),
          findPrevMatch: () => ({ count: 0, activeIndex: -1 }),
          replaceCurrentMatch: () => ({ count: 0, activeIndex: -1 }),
          replaceAllMatches: () => ({ replaced: 0, state: { count: 0, activeIndex: -1 } }),
          clearFind: noop,
          insertImage: (attrs: { src: string; alt?: string; title?: string }) =>
            mutate(`${currentMd}\n\n![${attrs.alt ?? ''}](${attrs.src})`),
          insertLink: (attrs: { href: string; text: string }) =>
            mutate(`${currentMd}\n\n[${attrs.text}](${attrs.href})`),
          insertTable: noop,
          addTableRowBefore: () => false,
          addTableRowAfter: () => false,
          deleteTableRow: () => false,
          addTableColBefore: () => false,
          addTableColAfter: () => false,
          deleteTableCol: () => false,
          setTableColumnAlignment: () => false,
          deleteTable: () => false,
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
          setEditable: (nextEditable: boolean) => pm.setAttribute('contenteditable', String(nextEditable)),
          setPlaceholder: (nextPlaceholder?: string) => {
            currentPlaceholder = nextPlaceholder
            syncPlaceholderAttrs(currentMd)
          },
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
          applyMarkdownEdit: (nextMd: string) => mutate(nextMd),
          getCursorContext: cursorCtx,
          replaceBeforeCursor: noop,
          insertText: (fragment: string) => mutate(`${currentMd}${fragment}`),
          replaceAllPlainText: (nextText: string) => mutate(nextText),
          focus: (pos?: 'start' | 'end') => {
            counters?.focusCalls?.push({ kind: 'focus', pos })
            pm.focus()
          },
          focusAtPoint: (point, focusOpts) => {
            counters?.focusCalls?.push({
              kind: 'focusAtPoint',
              clientX: point.clientX,
              clientY: point.clientY,
              avoidCodeBlockPreview: focusOpts?.avoidCodeBlockPreview,
            })
            if (counters?.focusAtPointResult === false) return false
            pm.focus()
            return true
          },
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
  return makeConversation(id, {
    title: 'Notes chat',
    profileId,
    cwd: '/vault/notes',
    model: 'faux/faux-1',
    completionSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
  })
}

export function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  typeIntoControl(textarea, value)
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  typeIntoControl(input, value)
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
  return d.getFullYear() === now.getFullYear()
    ? `${m}-${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getFullYear()}-${m}-${day}`
}

export async function openDropdownMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await flushAct(1)
}

export async function clickMenuItemByText(scope: ParentNode, text: string): Promise<void> {
  const items = [...scope.querySelectorAll('[role="menuitem"]')] as HTMLElement[]
  const found = items.find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected menuitem "${text}", got: ${items.map((el) => el.textContent).join(' | ')}`)
  await actClick(found)
  await flushAct(1)
}

export async function waitForProseMirror(host: ParentNode): Promise<HTMLElement> {
  let pm: HTMLElement | null = null
  await waitForCondition(() => {
    pm = host.querySelector('.helmx-md-host .ProseMirror') as HTMLElement | null
    return pm !== null
  })
  return pm!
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
  await flushAct(1)
}

export async function enterEdit(stageHost: ParentNode): Promise<HTMLElement> {
  await actClick(buttonByText(stageHost, 'Edit'))
  return waitForProseMirror(stageHost)
}

export async function clickAndSettle(el: Element | null | undefined): Promise<void> {
  await actClick(el)
  await settle()
}

export function findTabItem(scope: ParentNode, text: string): Element {
  const found = [...scope.querySelectorAll('.helmx-tab-strip-item')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected tab item "${text}"`)
  return found
}

export function findTabTrigger(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('.helmx-tab-strip-trigger')].find((el) =>
    (el.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined
  assert.ok(found !== undefined, `Expected tab trigger "${text}"`)
  return found
}

export function findSidebarFile(sidebar: ParentNode, text: string): HTMLButtonElement {
  const found = [...sidebar.querySelectorAll('.notes-tree-file')].find((el) =>
    (el.textContent ?? '').includes(text),
  ) as HTMLButtonElement | undefined
  assert.ok(found !== undefined, `Expected sidebar file "${text}"`)
  return found
}

export async function expandSidebarDir(sidebar: ParentNode, name: string): Promise<HTMLButtonElement> {
  const btn = [...sidebar.querySelectorAll('.notes-tree-chevron')].find((el) =>
    (el.getAttribute('aria-label') ?? '').includes(name),
  ) as HTMLButtonElement | undefined
  assert.ok(btn !== undefined, `Expected sidebar dir chevron "${name}"`)
  await actClick(btn)
  return btn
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

  if (url === null) return e('span', { className: 'attachment-chip', 'data-unresolved-src': src }, alt || src)
  return e('img', { className: 'test-resolved-md-img', src: url, alt, 'data-raw-src': src })
}

export function TestMarkdownView({ text, className, onLinkClick, resolveImage }: MarkdownViewProps): React.ReactElement {
  const parts: React.ReactNode[] = []
  const tokenRe = /(!)?\[([^\]]*)\]\(([^)]+)\)/g
  let lastIdx = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) parts.push(text.slice(lastIdx, match.index))
    const label = match[2]!
    const target = match[3]!
    parts.push(
      match[1] === '!'
        ? e(TestResolvedImage, { key: `img-${key++}`, src: target, alt: label, resolveImage })
        : e(
            'a',
            {
              key: `link-${key++}`,
              href: target,
              onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => onLinkClick?.(target, ev),
            },
            label,
          ),
    )
    lastIdx = match.index + match[0].length
  }
  if (lastIdx < text.length) parts.push(text.slice(lastIdx))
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
      modifiedAt: MODIFIED_OVERVIEW_MS,
      size: 180,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260412-1030-idea.md',
      title: 'Quick Architecture Idea',
      excerpt: 'Separate mechanism from policy cleanly.',
      modifiedAt: MODIFIED_IDEA_MS,
      size: 240,
      folder: 'inbox/2026-04',
    },
    {
      path: 'topics/linked.md',
      title: 'Linked Guide',
      excerpt: 'Arrived via relative Markdown link.',
      modifiedAt: MODIFIED_LINKED_MS,
      size: 90,
      folder: 'topics',
    },
    {
      path: 'inbox/2026-04/20260411-0800-book.md',
      title: 'Reading Clipping',
      excerpt: 'Short quote worth revisiting later.',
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
}

export interface SampleNoteFixture {
  path: string
  title: string
  content: string
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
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

export function makeNoteFixture(
  path: string,
  title: string,
  content: string,
  overrides: Partial<SampleNoteFixture> = {},
): SampleNoteFixture {
  return {
    path,
    title,
    content,
    ...noteLineMeta(content),
    modifiedAt: MODIFIED_OVERVIEW_MS,
    size: content.length,
    sha256: `sha-${title.toLowerCase().replace(/\W+/g, '-')}-1`,
    ...overrides,
  }
}

export const SAMPLE_NOTES: Record<string, SampleNoteFixture> = {
  'inbox/2026-04/20260412-1030-idea.md': makeNoteFixture(
    'inbox/2026-04/20260412-1030-idea.md',
    'Quick Architecture Idea',
    'Separate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.',
    { modifiedAt: MODIFIED_IDEA_MS, size: 240, sha256: 'sha-idea-1' },
  ),
  'inbox/2026-04/20260411-0800-book.md': makeNoteFixture(
    'inbox/2026-04/20260411-0800-book.md',
    'Reading Clipping',
    '# Reading Clipping\n\nShort quote worth revisiting later.',
    { modifiedAt: MODIFIED_BOOK_MS, size: 120, sha256: 'sha-book-1' },
  ),
  'topics/overview.md': makeNoteFixture(
    'topics/overview.md',
    'Vault Overview',
    '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).',
    { modifiedAt: MODIFIED_OVERVIEW_MS, size: 180, sha256: 'sha-overview-1' },
  ),
  'topics/linked.md': makeNoteFixture(
    'topics/linked.md',
    'Linked Guide',
    '# Linked Guide\n\nArrived via relative Markdown link.',
    { modifiedAt: MODIFIED_LINKED_MS, size: 90, sha256: 'sha-linked-1' },
  ),
}

export function getNotesComponents(): NotesClientComponents {
  return components
}

export async function loadNotesComponents(): Promise<NotesClientComponents> {
  mountSharedPluginNamespaces()
  const mod = await importBuiltinClientModule('builtin:notes', 'screen.tsx')
  components = { NotesLibraryScreen: mod['NotesLibraryScreen'] as NotesClientComponents['NotesLibraryScreen'] }
  return components
}

export interface NotesHarnessOptions {
  locale?: HelmxLocale
  isSplit?: boolean
  hostedSidebar?: boolean
  multiDocHosted?: boolean
  initialActive?: boolean
  wrapInActivity?: boolean
  strictMode?: boolean
  conversations?: ConversationSummary[]
  editorLoader?: MarkdownEditorLoader
  autoSaveDelayMs?: number
  onAction: (actionId: string, input: Record<string, unknown>) => unknown
  onFetchRoute?: (path: string, init?: RequestInit) => Promise<Response>
}

export function createHarness(options: NotesHarnessOptions) {
  const logs = {
    actions: [] as Array<{ actionId: string; input: Record<string, unknown> }>,
    fetches: [] as Array<{ path: string; method: string }>,
    screens: [] as string[],
    openScreens: [] as Array<{ target: string; options?: OpenScreenOptions }>,
    closeScreens: [] as Array<{ target: string; options?: CloseScreenOptions }>,
    splitScreens: [] as string[],
    standbyCalls: [] as Array<{ profileId: string; options?: OpenAgentStandbyOptions }>,
    notices: [] as Array<{ message: string; tone: string }>,
    paramUpdates: [] as Array<{ patch: Record<string, string | undefined>; push?: boolean }>,
    sidebarClaims: [] as Array<{ claimed: boolean; label?: string }>,
    tabMetaUpdates: [] as ScreenTabMetaUpdate[],
    pinCount: 0,
    closeTabCalls: [] as Array<{ force?: boolean } | undefined>,
    mobileCloses: 0,
  }
  let beforeTabCloseHandler: ScreenBeforeTabCloseHandler | null = null
  const conversations = options.conversations ?? []
  const plugins: PluginSummary[] = [
    makePlugin({ id: 'builtin:notes', name: { en: 'Notes', 'zh-CN': '笔记' }, version: '0.1.0' }),
  ]
  const noopUnsub = () => () => {}
  const emptyAsks: [] = []
  const pluginsSnapshot = { plugins, screens: [] }
  const docState = { hasValue: false, deleted: false, connected: true, value: undefined }
  const locale = options.locale ?? 'en'

  const fetchRoute = async (routePath: string, init?: RequestInit): Promise<Response> => {
    logs.fetches.push({ path: routePath, method: (init?.method ?? 'GET').toUpperCase() })
    if (options.onFetchRoute !== undefined) return options.onFetchRoute(routePath, init)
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
      if (opts?.split === true) {
        logs.splitScreens.push(target)
      } else {
        logs.screens.push(target)
        const cleanOpts: OpenScreenOptions | undefined =
          opts?.tabMode !== undefined || opts?.history !== undefined || opts?.replaceTarget !== undefined
            ? {
                ...(opts.tabMode !== undefined ? { tabMode: opts.tabMode } : {}),
                ...(opts.history !== undefined ? { history: opts.history } : {}),
                ...(opts.replaceTarget !== undefined ? { replaceTarget: opts.replaceTarget } : {}),
              }
            : undefined
        logs.openScreens.push({ target, ...(cleanOpts !== undefined ? { options: cleanOpts } : {}) })
      }
    },
    closeTarget: (target, opts) =>
      logs.closeScreens.push({ target, ...(opts !== undefined ? { options: opts } : {}) }),
    openAgentStandby: (profileId, opts) =>
      logs.standbyCalls.push({ profileId, ...(opts !== undefined ? { options: opts } : {}) }),
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message, tone) => logs.notices.push({ message, tone }),
    loadConversationDetail: () => undefined,
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: TestMarkdownView, codeBlock: ({ code }: { code: string }) => e('pre', null, code) },
  }

  const ctx: PluginClientContextType = {
    pluginId: 'builtin:notes',
    callAction: (actionId, input) => port.invokePluginAction('builtin:notes', actionId, input),
    fetchRoute,
    submitInput: async () => {},
    openScreen: (target, opts) => port.openTarget(target, opts),
    closeScreen: (target, opts) => port.closeTarget?.(target, opts),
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
  const isMultiDocMode = options.multiDocHosted !== undefined

  const mount = async (initialParams: Record<string, string> = {}) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const topbarActionsSlot = isMultiDocMode ? document.createElement('div') : null
    if (topbarActionsSlot !== null) {
      topbarActionsSlot.className = 'pane-actions test-topbar-actions'
      host.appendChild(topbarActionsSlot)
    }
    const sidebarSlot = options.hostedSidebar === true || isMultiDocMode ? document.createElement('div') : null
    if (sidebarSlot !== null) {
      sidebarSlot.className = 'sidebar-plugin-slot'
      sidebarSlot.addEventListener('click', (ev) => {
        const target = ev.target instanceof Element ? ev.target : null
        if (target?.closest('[data-sidebar-nav-close="true"]') !== null) logs.mobileCloses += 1
      })
      host.appendChild(sidebarSlot)
    }
    const stageHost = document.createElement('div')
    stageHost.className = 'test-stage-host'
    host.appendChild(stageHost)

    const root = createRoot(stageHost)
    const uiStateStore = new UiStateStore({ autoBindUnload: false })
    let currentParams = { ...initialParams }
    let setActiveExternal: ((next: boolean) => void) | null = null
    let rerenderExternal: (() => void) | null = null
    let unmounted = false

    function Wrapper() {
      const [params, setParamsState] = useState<Record<string, string>>(initialParams)
      const [tabActive, setTabActive] = useState<boolean>(options.initialActive !== false)
      const [, setTick] = useState(0)
      setActiveExternal = setTabActive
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
      const screenHostValue: ScreenHostState = isMultiDocMode
        ? {
            hosted: true,
            multiDocHosted: options.multiDocHosted !== false,
            active: tabActive,
            headerActionsSlot: topbarActionsSlot,
            sidebarSlot: options.isSplit === true ? null : sidebarSlot,
            sidebarPluginId: 'builtin:notes',
            onTabMetaChange: (meta) => logs.tabMetaUpdates.push(meta),
            setBeforeTabClose: (handler) => {
              beforeTabCloseHandler = handler
            },
            onPinTab: () => {
              logs.pinCount += 1
            },
            onCloseTab: (opts) => logs.closeTabCalls.push(opts),
          }
        : options.hostedSidebar === true
          ? {
              hosted: true,
              sidebarSlot,
              sidebarPluginId: 'builtin:notes',
              onSidebarClaimChange: (claimed: boolean, label?: string) =>
                logs.sidebarClaims.push({ claimed, ...(label !== undefined ? { label } : {}) }),
              closeMobileSidebar: () => {
                logs.mobileCloses += 1
              },
            }
          : { hosted: false }

      const screenNode = e(components.NotesLibraryScreen, {
        pluginId: 'builtin:notes',
        screenId: 'library',
        isSplit: options.isSplit === true,
        params,
        setParams,
        inlineDrawer: true,
        editorLoader: activeEditorLoader,
        ...(options.autoSaveDelayMs !== undefined ? { autoSaveDelayMs: options.autoSaveDelayMs } : {}),
      })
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
                  options.wrapInActivity === true
                    ? e(KeepAliveBoundary, { active: tabActive, children: screenNode })
                    : screenNode,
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
    await settle()

    return {
      host,
      stageHost,
      sidebarSlot,
      topbarActionsSlot: topbarActionsSlot!,
      getParams: () => currentParams,
      getBeforeTabClose: () => beforeTabCloseHandler,
      setActive: async (next: boolean) => {
        await act(async () => setActiveExternal?.(next))
        await settle()
      },
      rerender: async () => {
        await act(async () => rerenderExternal?.())
        await settle()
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

export function createNotesMemoryActions(opts: {
  notes?: Record<string, SampleNoteFixture>
  index?: typeof SAMPLE_INDEX
  shaPrefix?: string
  onSave?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onRename?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onCreate?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onAction?: (actionId: string, input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
} = {}) {
  const noteStore: Record<string, SampleNoteFixture> = opts.notes ?? structuredClone(SAMPLE_NOTES)
  const indexData = opts.index ?? structuredClone(SAMPLE_INDEX)
  let saveSeq = 0
  let createSeq = 0
  const shaPrefix = opts.shaPrefix ?? 'sha-saved'

  const onAction = async (actionId: string, input: Record<string, unknown>): Promise<unknown> => {
    if (opts.onAction !== undefined) {
      const custom = await opts.onAction(actionId, input, noteStore)
      if (custom !== undefined) return custom
    }
    if (actionId === 'index') {
      const base = structuredClone(indexData)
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
      if (opts.onSave !== undefined) return opts.onSave(input, noteStore)
      saveSeq += 1
      const p = String(input['path'] ?? '')
      const content = String(input['content'] ?? '')
      const sha = `${shaPrefix}-${saveSeq}`
      noteStore[p] = { ...noteStore[p]!, content, ...noteLineMeta(content), sha256: sha }
      return { path: p, content, sha256: sha, modifiedAt: MODIFIED_OVERVIEW_MS + saveSeq * 1000, size: content.length }
    }
    if (actionId === 'rename') {
      if (opts.onRename !== undefined) return opts.onRename(input, noteStore)
      const oldPath = String(input['path'] ?? '')
      const title = String(input['title'] ?? '')
      const dir = oldPath.includes('/') ? `${oldPath.slice(0, oldPath.lastIndexOf('/'))}/` : ''
      const newPath = `${dir}${title}.md`
      const prev = noteStore[oldPath]!
      delete noteStore[oldPath]
      noteStore[newPath] = { ...prev, path: newPath, title }
      indexData.notes = indexData.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title } : n))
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
    if (actionId === 'create') {
      if (opts.onCreate !== undefined) return opts.onCreate(input, noteStore)
      createSeq += 1
      const folder = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
      const newPath = `${folder}/note-${createSeq}.md`
      const content = '---\ntitle: ""\n---\n\n'
      const doc = makeNoteFixture(newPath, `note-${createSeq}`, content, {
        modifiedAt: MODIFIED_OVERVIEW_MS + createSeq * 1000,
        sha256: `sha-new-${createSeq}`,
      })
      noteStore[newPath] = doc
      return structuredClone(doc)
    }
    if (actionId === 'history') {
      return { gitAvailable: true, canInitGit: false, autoCommit: true, isOwnRepo: true, entries: [] }
    }
    return {}
  }

  return { noteStore, indexData, onAction, getSaveSeq: () => saveSeq, getCreateSeq: () => createSeq }
}

export type NotesHarness = ReturnType<typeof createHarness>
export type NotesMounted = Awaited<ReturnType<NotesHarness['mount']>>

export async function withNotesMounted<T>(
  options: NotesHarnessOptions & { metaRev?: number },
  initialParams: Record<string, string>,
  fn: (ctx: NotesMounted & { harness: NotesHarness }) => T | Promise<T>,
): Promise<T> {
  if (options.metaRev !== undefined) {
    setBuiltinClientStub({ docs: { meta: { rev: options.metaRev } }, conversations: options.conversations ?? [] })
  }
  const harness = createHarness(options)
  const mounted = await harness.mount(initialParams)
  try {
    return await fn({ ...mounted, harness })
  } finally {
    mounted.unmount()
  }
}
