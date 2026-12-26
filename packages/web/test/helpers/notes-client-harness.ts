/**
 * Shared DOM harness, fixtures, and deterministic WYSIWYG loader for `builtin:notes` client tests.
 */
import assert from 'node:assert/strict'
import * as React from 'react'
import { act, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeAll, beforeEach } from 'vitest'
import type { CloseScreenOptions, ConversationSummary, OpenAgentStandbyOptions, OpenScreenOptions, PluginClientContext as PluginClientContextType, PluginUiContribution, ScreenProps } from '@helmx/protocol/browser'
import type { MarkdownViewProps } from '@helmx/plugin-client'
import {
  KeepAliveBoundary, TooltipProvider, ScreenHostContext, ScreenTopbarNavigationContext, UiStateProvider, UiStateScope, UiStateStore,
  type HelmxLocale, type MarkdownEditorActiveState, type MarkdownEditorLoader, type MarkdownWysiwygEditorInstance,
  type MarkdownWysiwygEditorOptions, type ScreenBeforeTabCloseHandler, type ScreenHostState, type ScreenTabMetaUpdate,
  type ScreenTopbarNavigationState,
} from '@helmx/ui'
import { PluginClientContext, PluginClientHostContext, ScreenParamsContext } from '@helmx/plugin-client'
import { createBuiltinHostHarness, importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './builtin-clients.js'
import { actClick, actKey, actType, buttonByText, flushAct, flushMacrotask, makeRect, mockMatchMedia, mountDomRoot, settle, waitForCondition, withMockClipboard } from './dom-harness.js'
import { deferred as createDeferred, makeConversation, makePlugin, makeTestStore } from './fixtures.js'

export { actClick, actKey, actType, buttonByText, createDeferred, flushAct, flushMacrotask, makeRect, mockMatchMedia, settle, waitForCondition, withMockClipboard }
export const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React
export const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u
export const NOTES_UI_STATE_OWNER = 'plugin:builtin:notes'

export interface NotesClientComponents {
  NotesLibraryScreen: (p: Partial<ScreenProps> & { inlineDialog?: boolean; editorLoader?: MarkdownEditorLoader; autoSaveDelayMs?: number }) => React.ReactElement
}
let components: NotesClientComponents
const EMPTY_EDITOR_STATE: MarkdownEditorActiveState = {
  headingLevel: 0, bold: false, italic: false, strike: false, inlineCode: false, codeBlock: false,
  codeBlockLanguage: '', bulletList: false, orderedList: false, taskList: false, blockquote: false, linkHref: null, table: null,
}
export type FocusCallRecord = { kind: 'focus'; pos?: 'start' | 'end' } | { kind: 'focusAtPoint'; clientX: number; clientY: number; avoidCodeBlockPreview?: boolean }

type MdToken = { kind: 'text'; text: string } | { kind: 'img' | 'link'; label: string; target: string }
function tokenizeMd(text: string): MdToken[] {
  const out: MdToken[] = []
  const re = /(!)?\[([^\]]*)\]\(([^)]+)\)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push({ kind: 'text', text: text.slice(last, m.index) })
    out.push({ kind: m[1] === '!' ? 'img' : 'link', label: m[2] ?? '', target: m[3] ?? '' })
    last = m.index + m[0].length
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) })
  return out
}

export function createDomWysiwygLoader(counters?: { mounts: number; destroys: number; focusCalls?: FocusCallRecord[]; focusAtPointResult?: boolean }): MarkdownEditorLoader {
  return {
    reset: () => {},
    load: async () => ({
      createMarkdownWysiwygEditor: async (opts: MarkdownWysiwygEditorOptions): Promise<MarkdownWysiwygEditorInstance> => {
        if (counters) counters.mounts += 1
        let destroyed = false
        let currentMd = opts.initialMarkdown
        const [undoStack, redoStack, imgDisposers]: [string[], string[], Array<() => void>] = [[], [], []]
        let currentState: MarkdownEditorActiveState = { ...EMPTY_EDITOR_STATE }
        let currentPlaceholder = opts.placeholder
        const pm = Object.assign(document.createElement('div'), { className: 'ProseMirror helmx-md-prosemirror' })
        pm.setAttribute('contenteditable', String(opts.editable !== false))
        if (opts.ariaLabel !== undefined) pm.setAttribute('aria-label', opts.ariaLabel)
        const syncPh = (md: string): void => {
          if (md === '') pm.setAttribute('data-empty', 'true')
          else pm.removeAttribute('data-empty')
          if (currentPlaceholder) pm.setAttribute('data-placeholder', currentPlaceholder)
          else pm.removeAttribute('data-placeholder')
        }
        const clearImgs = (): void => { while (imgDisposers.length > 0) imgDisposers.pop()!() }
        const renderDom = (md: string): void => {
          pm.setAttribute('data-markdown', md); syncPh(md); clearImgs(); pm.replaceChildren()
          const p = document.createElement('p')
          for (const tok of tokenizeMd(md)) {
            if (tok.kind === 'text') p.appendChild(document.createTextNode(tok.text))
            else if (tok.kind === 'link') { const a = Object.assign(document.createElement('a'), { textContent: tok.label }); a.setAttribute('href', tok.target); p.appendChild(a) }
            else {
              const span = Object.assign(document.createElement('span'), { className: 'helmx-md-image-wrap', textContent: tok.label || tok.target })
              p.appendChild(span)
              if (opts.resolveImageSrc) {
                const ctrl = new AbortController(); imgDisposers.push(() => ctrl.abort())
                void opts.resolveImageSrc(tok.target, ctrl.signal).then((res) => {
                  if (destroyed || ctrl.signal.aborted || res === null) { res?.dispose?.(); return }
                  if (res.dispose) imgDisposers.push(res.dispose)
                  const img = Object.assign(document.createElement('img'), { className: 'helmx-md-image', src: res.url, alt: tok.label })
                  img.setAttribute('data-raw-src', tok.target); span.replaceChildren(img)
                })
              }
            }
          }
          pm.appendChild(p)
        }
        const cursorCtx = () => ({ textBeforeCursor: currentMd, isAtDocStart: currentMd.length === 0, isAtDocEnd: true, inStructuredBlock: false })
        renderDom(currentMd)
        const mutate = (nextMd: string, patch?: Partial<MarkdownEditorActiveState>, recordUndo = true): void => {
          if (destroyed) return
          if (recordUndo) { undoStack.push(currentMd); redoStack.length = 0 }
          currentMd = nextMd; if (patch) currentState = { ...currentState, ...patch }
          renderDom(currentMd); opts.onSelectionChange?.(currentState); opts.onUserMarkdownChange(currentMd); opts.onCursorContextChange?.(cursorCtx())
        }
        const onKeyDown = (ev: KeyboardEvent): void => {
          if (destroyed || opts.onKeyDown?.(ev, cursorCtx()) === true || ev.defaultPrevented) return
          if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); ev.stopPropagation(); opts.onSave?.() }
        }
        const onClick = (ev: MouseEvent): void => {
          const a = !destroyed && ev.target instanceof Element ? ev.target.closest('a[href]') : null
          const href = a instanceof HTMLAnchorElement ? a.getAttribute('href') : null
          if (href) { ev.preventDefault(); if (ev.metaKey || ev.ctrlKey) opts.onLinkClick?.(href, ev) }
        }
        const onTestSetMd = (ev: Event): void => { const d = (ev as CustomEvent<string>).detail; if (typeof d === 'string') mutate(d) }
        pm.addEventListener('keydown', onKeyDown); pm.addEventListener('click', onClick); pm.addEventListener('test:set-markdown', onTestSetMd)
        opts.container.replaceChildren(pm)

        const EMPTY_FIND = { count: 0, activeIndex: -1 }
        const impl: Partial<MarkdownWysiwygEditorInstance> = {
          toggleHeading: (level: 1 | 2 | 3) => mutate(`${'#'.repeat(level)} ${currentMd.replace(/^#{1,6}\s+/, '')}`, { headingLevel: level }),
          toggleBold: () => { const b = !currentState.bold; mutate(b ? `**${currentMd}**` : currentMd.replace(/^\*\*|\*\*$/g, ''), { bold: b }) },
          setLink: (href, o) => { const t = href.trim(); mutate(t ? `${currentMd} [${o?.text?.trim() || t}](${t})` : currentMd, { linkHref: t || null }) },
          getLinkContext: () => ({ href: currentState.linkHref, text: '', hasSelection: false }),
          getSelectedText: () => '',
          setFindQuery: ({ query, matchCase }) => {
            if (!query) return EMPTY_FIND
            const [hay, needle] = matchCase ? [currentMd, query] : [currentMd.toLowerCase(), query.toLowerCase()]
            let count = 0; for (let pos = 0; (pos = hay.indexOf(needle, pos)) !== -1; pos += needle.length) count += 1
            return { count, activeIndex: count > 0 ? 0 : -1 }
          },
          findNextMatch: () => EMPTY_FIND, findPrevMatch: () => EMPTY_FIND, replaceCurrentMatch: () => EMPTY_FIND,
          replaceAllMatches: () => ({ replaced: 0, state: EMPTY_FIND }),
          insertImage: ({ src, alt }) => mutate(`${currentMd}\n\n![${alt ?? ''}](${src})`),
          insertLink: ({ href, text, replaceBefore = 0 }) => mutate(`${currentMd.slice(0, Math.max(0, currentMd.length - replaceBefore))}[${text}](${href})`),
          undo: () => { const prev = undoStack.pop(); if (prev !== undefined) { redoStack.push(currentMd); mutate(prev, undefined, false) } },
          redo: () => { const next = redoStack.pop(); if (next !== undefined) { undoStack.push(currentMd); mutate(next, undefined, false) } },
          setEditable: (v) => pm.setAttribute('contenteditable', String(v)),
          setPlaceholder: (p) => { currentPlaceholder = p; syncPh(currentMd) },
          setControlAttributes: (a) => { if (a.ariaLabel !== undefined) pm.setAttribute('aria-label', a.ariaLabel) },
          setMarkdown: (m) => { if (!destroyed && m !== currentMd) { currentMd = m; renderDom(currentMd) } },
          applyMarkdownEdit: (m) => mutate(m), getCursorContext: cursorCtx,
          replaceBeforeCursor: (count, fragment) => mutate(`${currentMd.slice(0, Math.max(0, currentMd.length - count))}${fragment}`),
          insertText: (frag) => mutate(`${currentMd}${frag}`), replaceAllPlainText: (t) => mutate(t),
          focus: (pos) => { counters?.focusCalls?.push({ kind: 'focus', pos }); pm.focus() },
          focusAtPoint: (pt, fOpts) => {
            counters?.focusCalls?.push({ kind: 'focusAtPoint', clientX: pt.clientX, clientY: pt.clientY, avoidCodeBlockPreview: fOpts?.avoidCodeBlockPreview })
            if (counters?.focusAtPointResult === false) return false
            pm.focus(); return true
          },
          getActiveState: () => currentState, getMarkdown: () => currentMd,
          destroy: () => {
            if (destroyed) return
            destroyed = true; if (counters) counters.destroys += 1; clearImgs()
            pm.removeEventListener('keydown', onKeyDown); pm.removeEventListener('click', onClick); pm.removeEventListener('test:set-markdown', onTestSetMd); pm.remove()
          },
        }
        return new Proxy(impl, { get: (t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : k in t ? t[k as keyof typeof impl] : () => false) }) as MarkdownWysiwygEditorInstance
      },
    }),
  }
}

export const makeNotesConv = (id: number, profileId = 'notes'): ConversationSummary =>
  makeConversation(id, { title: 'Notes chat', profileId, cwd: '/vault/notes', model: 'faux/faux-1', completionSeq: 1, createdAt: 1000, updatedAt: 1000 })
const pad2 = (n: number): string => String(n).padStart(2, '0')
export const formatExpectedLocalMinute = (ms: number): string => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` }
export const formatExpectedShortDate = (ms: number): string => {
  const d = new Date(ms); const [m, day] = [pad2(d.getMonth() + 1), pad2(d.getDate())]
  return d.getFullYear() === new Date().getFullYear() ? `${m}-${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${d.getFullYear()}-${m}-${day}`
}

export async function openDropdownMenu(trigger: HTMLElement): Promise<void> {
  await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
}
export async function clickMenuItemByText(scope: ParentNode, text: string): Promise<void> {
  const items = [...scope.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const found = items.find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected menuitem "${text}", got: ${items.map((el) => el.textContent).join(' | ')}`)
  await actClick(found)
}
export async function waitForProseMirror(host: ParentNode): Promise<HTMLElement> {
  let pm: HTMLElement | null = null; await waitForCondition(() => (pm = host.querySelector<HTMLElement>('.helmx-md-host .ProseMirror')) !== null); return pm!
}
export const getWysiwygBody = (host: ParentNode): string => {
  const pm = host.querySelector<HTMLElement>('.helmx-md-host .ProseMirror'); assert.ok(pm !== null); return pm.getAttribute('data-markdown') ?? ''
}
export async function setWysiwygBody(host: ParentNode, nextMarkdown: string): Promise<void> {
  const pm = host.querySelector<HTMLElement>('.helmx-md-host .ProseMirror'); assert.ok(pm !== null)
  await act(async () => { pm.dispatchEvent(new CustomEvent('test:set-markdown', { detail: nextMarkdown })) })
}
export async function enterEdit(stageHost: ParentNode): Promise<HTMLElement> { await actClick(buttonByText(stageHost, 'Edit')); return waitForProseMirror(stageHost) }
export const queryTitleInput = (scope: ParentNode) => scope.querySelector<HTMLTextAreaElement>('textarea.notes-wysiwyg-title-input')!

export async function blurNoteTitle(host: ParentNode, body: HTMLElement, title: string, harness: NotesHarness, expected = 1) {
  const input = queryTitleInput(host)
  await actType(input, title)
  await act(async () => { input.focus(); body.focus() })
  await waitForCondition(() => harness.calls('rename').length === expected)
  return input
}

export async function selectNoteText(node: Node, text?: string, rect?: DOMRect) {
  const range = document.createRange()
  if (text === undefined) range.selectNodeContents(node)
  else {
    const offset = node.textContent?.indexOf(text) ?? -1
    assert.ok(offset >= 0, `Missing paragraph text: ${text}`)
    range.setStart(node, offset)
    range.setEnd(node, offset + text.length)
  }
  if (rect) {
    range.getClientRects = () => Object.assign([rect], { item: (i: number) => i === 0 ? rect : null })
    range.getBoundingClientRect = () => rect
  }
  await act(async () => {
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
}

/**
 * Inline formatting moved from the persistent toolbar into the shared selection bar:
 * select the first prose paragraph, wait for the floating bar, toggle Bold through it.
 */
export async function actViaSelectionBar(stageHost: ParentNode, action: 'bold' | 'italic' | 'strike' | 'inline-code' | 'link'): Promise<void> {
  const pm = stageHost.querySelector<HTMLElement>('.helmx-md-host .ProseMirror'); assert.ok(pm !== null)
  const textNode = pm.querySelector('p')?.firstChild; assert.ok(textNode !== null && textNode !== undefined)
  await selectNoteText(textNode)
  const sel = `[data-helmx-selection-bar="true"] [data-selection-action="${action}"]`
  await waitForCondition(() => stageHost.querySelector<HTMLButtonElement>(sel) !== null)
  await actClick(stageHost.querySelector<HTMLButtonElement>(sel))
}
export const toggleBoldViaSelectionBar = (stageHost: ParentNode): Promise<void> => actViaSelectionBar(stageHost, 'bold')
export function findByText<T extends Element = HTMLElement>(scope: ParentNode, selector: string, text: string): T {
  const found = [...scope.querySelectorAll<T>(selector)].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(found !== undefined, `Expected ${selector} matching "${text}"`); return found
}
export const findTabItem = (s: ParentNode, t: string): Element => findByText(s, '.helmx-tab-strip-item', t)
export const findTabTrigger = (s: ParentNode, t: string): HTMLButtonElement => findByText<HTMLButtonElement>(s, '.helmx-tab-strip-trigger', t)
export const findSidebarFile = (s: ParentNode, t: string): HTMLButtonElement => findByText<HTMLButtonElement>(s, '.notes-tree-file', t)
export const findCard = (s: ParentNode, t: string): HTMLElement => findByText<HTMLElement>(s, '.notes-card', t)
export const findCardMain = (s: ParentNode, t: string): HTMLButtonElement => findByText<HTMLButtonElement>(s, '.notes-card-main', t)
export const queryTabMenuBtn = (s: ParentNode): HTMLButtonElement => s.querySelector('button[aria-label="Note actions"], button[aria-label="笔记操作"]') as HTMLButtonElement
export async function clickTabMenuItem(stageHost: ParentNode, text: string, menuScope: ParentNode = document.body): Promise<void> {
  await openDropdownMenu(queryTabMenuBtn(stageHost)); await clickMenuItemByText(menuScope, text)
}
export const activeSurface = (stageHost: ParentNode): HTMLElement => {
  const s = [...stageHost.querySelectorAll<HTMLElement>('.notes-reader-surface')].find((el) => el.style.display !== 'none'); assert.ok(s !== undefined); return s
}
export async function expandSidebarDir(sidebar: ParentNode, name: string): Promise<HTMLButtonElement> {
  const btn = [...sidebar.querySelectorAll<HTMLButtonElement>('.notes-tree-chevron')].find((el) => (el.getAttribute('aria-label') ?? '').includes(name))
  assert.ok(btn !== undefined); await actClick(btn); return btn
}
export const dispatchNotesCommand = (commandId: 'new-note' | 'edit-note' | 'ask-ai-note' | 'note-history', panel: 'primary' | 'split' = 'primary'): void => {
  window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'run-plugin-command', panel, pluginId: 'builtin:notes', commandId } }))
}
export const makeStandbyCall = (id: string, label: string, hint: string, target: string) => ({
  profileId: 'notes', options: { split: true, references: [{ provider: 'builtin:notes', id, label, hint, icon: 'file-text', target }] },
})
export async function askAboutParagraph(stageHost: HTMLElement, pm: HTMLElement, text: string) {
  const node = pm.querySelector('p')!.firstChild!
  await selectNoteText(node, text)
  const selector = '[data-helmx-selection-bar="true"] button'
  await waitForCondition(() => !!stageHost.querySelector(selector))
  await actClick(stageHost.querySelector(selector))
}

export async function uploadFileInput(scope: ParentNode, filename: string, mime = 'image/png', bytes = [0x89, 0x50, 0x4e, 0x47]): Promise<void> {
  const input = scope.querySelector<HTMLInputElement>('input.helmx-md-file-input')!
  Object.defineProperty(input, 'files', { value: [new File([new Uint8Array(bytes)], filename, { type: mime })], configurable: true })
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true }))); await settle()
}
export async function withBlobUrlMock<T>(prefix: string, fn: (state: { created: string[]; revoked: string[] }) => Promise<T> | T): Promise<T> {
  const [created, revoked]: [string[], string[]] = [[], []]; let seq = 0
  const [origCreate, origRevoke] = [URL.createObjectURL, URL.revokeObjectURL]
  URL.createObjectURL = () => { const url = `blob:${prefix}-${++seq}`; created.push(url); return url }
  URL.revokeObjectURL = (url: string) => void revoked.push(url)
  try { return await fn({ created, revoked }) } finally { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke }
}
export const makePngResponse = (filename = 'arch.png', download = false): Response => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
  status: 200, headers: { 'content-type': download ? 'application/octet-stream' : 'image/png', 'content-disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"` },
})
export const makeUploadResponse = (storedPath: string, name: string, relPrefix: string, seq: number): Response => {
  const isPng = name.endsWith('.png'); const rel = `${relPrefix}${storedPath}`
  return new Response(JSON.stringify({
    path: storedPath, name: storedPath.split('/').at(-1), mime: isPng ? 'image/png' : 'application/pdf', inlineSafe: isPng,
    size: 16, sha256: `sha-up-${seq}`, modifiedAt: Date.now(), relativePath: rel, markdownLink: isPng ? `![${name}](${rel})` : `[${name}](${rel})`,
  }), { status: 201, headers: { 'content-type': 'application/json' } })
}

function TestResolvedImage({ src, alt, resolveImage }: { src: string; alt: string; resolveImage?: MarkdownViewProps['resolveImage'] }): React.ReactElement {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!resolveImage) return
    const ctrl = new AbortController(); let disposeFn: (() => void) | undefined; let active = true
    void resolveImage(src, ctrl.signal).then((res) => { if (!active || ctrl.signal.aborted) { res?.dispose?.(); return }; disposeFn = res?.dispose; setUrl(res === null ? null : res.url) })
    return () => { active = false; ctrl.abort(); disposeFn?.() }
  }, [src, resolveImage])
  return url === null ? e('span', { className: 'attachment-chip', 'data-unresolved-src': src }, alt || src) : e('img', { className: 'test-resolved-md-img', src: url, alt, 'data-raw-src': src })
}
export function TestMarkdownView({ text, className, onLinkClick, resolveImage }: MarkdownViewProps): React.ReactElement {
  return e('div', { className: className ?? 'msg-ai-body' }, ...tokenizeMd(text).map((tok, i) =>
    tok.kind === 'text' ? tok.text
    : tok.kind === 'img' ? e(TestResolvedImage, { key: `i-${i}`, src: tok.target, alt: tok.label, resolveImage })
    : e('a', { key: `l-${i}`, href: tok.target, onClick: (ev: React.MouseEvent<HTMLAnchorElement>) => onLinkClick?.(tok.target, ev) }, tok.label),
  ))
}

export const MODIFIED_OVERVIEW_MS = Date.parse('2026-04-15T14:20:00Z')
export const MODIFIED_IDEA_MS = Date.parse('2026-04-14T09:45:00Z')
export const CAPTURED_IDEA_ISO = '2026-03-01T08:15:00Z'
export const MODIFIED_LINKED_MS = Date.parse('2026-04-13T11:10:00Z')
export const MODIFIED_BOOK_MS = Date.parse('2026-04-11T08:00:00Z')
export interface SampleNoteEntry { path: string; title: string; excerpt: string; modifiedAt: number; size: number; folder: string; tags?: string[]; preview?: string }
export interface SampleTreeNode { name: string; path: string; kind: 'dir' | 'file'; count?: number; children?: SampleTreeNode[]; title?: string; modifiedAt?: number }
export interface SampleIndex { vaultDir: string; notes: SampleNoteEntry[]; tree: SampleTreeNode[]; tags?: Array<{ tag: string; count: number }> }
export interface SampleNoteFixture { path: string; title: string; content: string; totalLines: number; startLine: number; endLine: number; hasMore: boolean; modifiedAt: number; size: number; sha256: string }

export function makeNotesIndex(vaultDir: string, notes: SampleNoteEntry[], tags?: Array<{ tag: string; count: number }>): SampleIndex {
  const root: SampleTreeNode[] = []
  for (const note of notes) {
    const segs = note.path.split('/'); let cur = root
    for (let i = 0; i < segs.length - 1; i += 1) {
      let dir = cur.find((n) => n.kind === 'dir' && n.name === segs[i])
      if (!dir) { dir = { name: segs[i]!, path: segs.slice(0, i + 1).join('/'), kind: 'dir', count: 0, children: [] }; cur.push(dir) }
      dir.count = (dir.count ?? 0) + 1; cur = dir.children!
    }
    cur.push({ name: segs.at(-1)!, path: note.path, kind: 'file', title: note.title, modifiedAt: note.modifiedAt })
  }
  const sortTree = (nodes: SampleTreeNode[]): void => { nodes.sort((a, b) => (a.kind !== b.kind ? (a.kind === 'dir' ? -1 : 1) : a.name.localeCompare(b.name))); for (const n of nodes) if (n.children) sortTree(n.children) }
  sortTree(root)
  return { vaultDir, notes, tree: root, ...(tags !== undefined ? { tags } : {}) }
}
export const makeVault = (id: string, label: string, path: string, extra: Record<string, unknown> = {}) => ({ id, label, nodeId: 'local', path, isDefault: id === 'default', exists: true, online: true, ...extra })
export const SAMPLE_INDEX: SampleIndex = makeNotesIndex('/tmp-vault/notes', [
  { path: 'topics/overview.md', title: 'Vault Overview', excerpt: 'Read the linked guide for details.', modifiedAt: MODIFIED_OVERVIEW_MS, size: 180, folder: 'topics' },
  { path: 'inbox/2026-04/20260412-1030-idea.md', title: 'Quick Architecture Idea', excerpt: 'Separate mechanism from policy cleanly.', modifiedAt: MODIFIED_IDEA_MS, size: 240, folder: 'inbox/2026-04' },
  { path: 'topics/linked.md', title: 'Linked Guide', excerpt: 'Arrived via relative Markdown link.', modifiedAt: MODIFIED_LINKED_MS, size: 90, folder: 'topics' },
  { path: 'inbox/2026-04/20260411-0800-book.md', title: 'Reading Clipping', excerpt: 'Short quote worth revisiting later.', modifiedAt: MODIFIED_BOOK_MS, size: 120, folder: 'inbox/2026-04' },
])
export function noteLineMeta(content: string): { totalLines: number; startLine: number; endLine: number; hasMore: boolean } {
  if (content === '') return { totalLines: 0, startLine: 0, endLine: 0, hasMore: false }
  const norm = content.replace(/\r\n?/g, '\n'); const lines = norm.split('\n'); if (norm.endsWith('\n')) lines.pop()
  return { totalLines: lines.length, startLine: lines.length === 0 ? 0 : 1, endLine: lines.length, hasMore: false }
}
export const makeNoteFixture = (path: string, title: string, content: string, overrides: Partial<SampleNoteFixture> = {}): SampleNoteFixture => ({
  path, title, content, ...noteLineMeta(content), modifiedAt: MODIFIED_OVERVIEW_MS, size: content.length, sha256: `sha-${title.toLowerCase().replace(/\W+/g, '-')}-1`, ...overrides,
})
export const SAMPLE_NOTES: Record<string, SampleNoteFixture> = {
  'inbox/2026-04/20260412-1030-idea.md': makeNoteFixture('inbox/2026-04/20260412-1030-idea.md', 'Quick Architecture Idea', 'Separate mechanism from policy cleanly.\n\n---\n\n### 原始记录\n\nOriginal spoken ramble verbatim.', { modifiedAt: MODIFIED_IDEA_MS, size: 240, sha256: 'sha-idea-1' }),
  'inbox/2026-04/20260411-0800-book.md': makeNoteFixture('inbox/2026-04/20260411-0800-book.md', 'Reading Clipping', '# Reading Clipping\n\nShort quote worth revisiting later.', { modifiedAt: MODIFIED_BOOK_MS, size: 120, sha256: 'sha-book-1' }),
  'topics/overview.md': makeNoteFixture('topics/overview.md', 'Vault Overview', '# Vault Overview\n\nSee [Linked Guide](./linked.md) and [External](https://example.com).', { modifiedAt: MODIFIED_OVERVIEW_MS, size: 180, sha256: 'sha-overview-1' }),
  'topics/linked.md': makeNoteFixture('topics/linked.md', 'Linked Guide', '# Linked Guide\n\nArrived via relative Markdown link.', { modifiedAt: MODIFIED_LINKED_MS, size: 90, sha256: 'sha-linked-1' }),
}
export const getNotesComponents = (): NotesClientComponents => components
export async function loadNotesComponents(): Promise<NotesClientComponents> {
  mountSharedPluginNamespaces()
  components = { NotesLibraryScreen: (await importBuiltinClientModule('builtin:notes', 'screen.tsx'))['NotesLibraryScreen'] as NotesClientComponents['NotesLibraryScreen'] }
  return components
}
export function setupNotesTestSuite(): void {
  let resetCache: () => void = () => {}
  beforeAll(async () => { await loadNotesComponents(); resetCache = (await importBuiltinClientModule('builtin:notes', 'notes-cache.ts'))['resetNotesCacheForTests'] as () => void })
  beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); resetCache() })
}

export interface NotesHarnessOptions {
  locale?: HelmxLocale; isSplit?: boolean; hostedSidebar?: boolean; observeHost?: boolean; initialActive?: boolean
  /** Host-injected merged navigation (narrow right-stage overlay) consumed by the frame topbar. */
  hostNavigation?: ScreenTopbarNavigationState
  wrapInActivity?: boolean; strictMode?: boolean; conversations?: ConversationSummary[]; editorLoader?: MarkdownEditorLoader
  markdownView?: React.ComponentType<MarkdownViewProps>
  requestChannelTicket?: PluginClientContextType['requestChannelTicket']
  autoSaveDelayMs?: number; onAction: (actionId: string, input: Record<string, unknown>) => unknown
  onFetchRoute?: (path: string, init?: RequestInit) => Promise<Response>
}

const NOTES_HOST_PLUGIN = 'builtin:notes'
const NOTES_HOST_MODULE = 'screen.tsx'
let hostModuleSequence = 0

function noteScreenTarget(params: Record<string, string> = {}) {
  return { kind: 'screen' as const, pluginId: NOTES_HOST_PLUGIN, screenId: 'library', params }
}

export function createHarness(options: NotesHarnessOptions) {
  const logs = {
    actions: [] as Array<{ actionId: string; input: Record<string, unknown> }>, fetches: [] as Array<{ path: string; method: string }>,
    screens: [] as string[], openScreens: [] as Array<{ target: string; options?: OpenScreenOptions }>,
    closeScreens: [] as Array<{ target: string; options?: CloseScreenOptions }>, splitScreens: [] as string[],
    standbyCalls: [] as Array<{ profileId: string; options?: OpenAgentStandbyOptions }>, notices: [] as Array<{ message: string; tone: string }>,
    paramUpdates: [] as Array<{ patch: Record<string, string | undefined>; push?: boolean }>,
    sidebarClaims: [] as Array<{ claimed: boolean; label?: string }>, tabMetaUpdates: [] as ScreenTabMetaUpdate[],
    pinCount: 0, closeTabCalls: [] as Array<{ force?: boolean } | undefined>, mobileCloses: 0,
    titleClaims: [] as Array<{ claimed: boolean; hideIcon: boolean }>,
  }
  const followNavigation = !options.observeHost
  let navigateHost: ((target: string, opts?: OpenScreenOptions & { split?: boolean }) => void) | undefined
  let closeHost: ((target: string, opts?: CloseScreenOptions) => void) | undefined
  let navigate: (target: string, split: boolean) => void = () => {}
  let beforeTabCloseHandler: ScreenBeforeTabCloseHandler | null = null
  const base = createBuiltinHostHarness({
    pluginId: 'builtin:notes', locale: options.locale ?? 'en', conversations: options.conversations ?? [],
    plugins: [makePlugin({ id: 'builtin:notes', name: { en: 'Notes', 'zh-CN': '笔记' }, version: '0.1.0' })],
    onAction: (_pid, actionId, input) => { logs.actions.push({ actionId, input }); return options.onAction(actionId, input) },
  })
  const fetchRoute = async (routePath: string, init?: RequestInit): Promise<Response> => {
    logs.fetches.push({ path: routePath, method: (init?.method ?? 'GET').toUpperCase() })
    if (options.onFetchRoute) return options.onFetchRoute(routePath, init)
    throw new Error(`Unexpected fetchRoute: ${routePath}`)
  }
  const port = Object.assign(base.port, {
    fetchPluginRoute: (_pid: string, routePath: string, init?: RequestInit) => fetchRoute(routePath, init),
    openTarget: (target: string, opts?: OpenScreenOptions & { split?: boolean }) => {
      if (navigateHost) navigateHost(target, opts)
      else if (followNavigation) navigate(target, opts?.split === true)
      if (opts?.split === true) { logs.splitScreens.push(target); return }
      logs.screens.push(target)
      const cleanOpts: OpenScreenOptions | undefined = opts?.tabMode !== undefined || opts?.history !== undefined || opts?.replaceTarget !== undefined
        ? { ...(opts.tabMode !== undefined ? { tabMode: opts.tabMode } : {}), ...(opts.history !== undefined ? { history: opts.history } : {}), ...(opts.replaceTarget !== undefined ? { replaceTarget: opts.replaceTarget } : {}) } : undefined
      logs.openScreens.push({ target, ...(cleanOpts !== undefined ? { options: cleanOpts } : {}) })
    },
    closeTarget: (target: string, opts?: CloseScreenOptions) => {
      logs.closeScreens.push({ target, ...(opts !== undefined ? { options: opts } : {}) })
      if (closeHost) closeHost(target, opts)
      else if (followNavigation && target.startsWith('screen:builtin:notes/library?')) navigate('screen:builtin:notes/library', options.isSplit === true)
    },
    openAgentStandby: (profileId: string, opts?: OpenAgentStandbyOptions) => logs.standbyCalls.push({ profileId, ...(opts !== undefined ? { options: opts } : {}) }),
    notify: (message: string, tone: string) => logs.notices.push({ message, tone }),
    markdown: { view: options.markdownView ?? TestMarkdownView, codeBlock: ({ code }: { code: string }) => e('pre', null, code) },
  })
  const ctx: PluginClientContextType = Object.assign(base.ctx, {
    ...(options.requestChannelTicket ? { requestChannelTicket: options.requestChannelTicket } : {}),
    fetchRoute, openScreen: (target: string, opts?: OpenScreenOptions) => port.openTarget(target, opts),
    closeScreen: (target: string, opts?: CloseScreenOptions) => port.closeTarget?.(target, opts),
  })
  const activeEditorLoader = options.editorLoader ?? createDomWysiwygLoader()
  const observedFrame = options.observeHost === true

  const mount = async (initialParams: Record<string, string> = {}) => {
    const host = document.createElement('div'); document.body.appendChild(host)
    const topbarActionsSlot = observedFrame ? Object.assign(document.createElement('div'), { className: 'pane-actions test-topbar-actions' }) : null
    const headerTitleSlot = observedFrame
      ? Object.assign(document.createElement('span'), { className: 'pane-title-slot test-header-title-slot' }) : null
    if (topbarActionsSlot) host.appendChild(topbarActionsSlot)
    if (headerTitleSlot) host.appendChild(headerTitleSlot)
    const sidebarSlot = options.hostedSidebar && !options.isSplit ? Object.assign(document.createElement('div'), { className: 'sidebar-plugin-slot' }) : null
    if (sidebarSlot) {
      sidebarSlot.addEventListener('click', (ev) => { if (ev.target instanceof Element && ev.target.closest('[data-sidebar-nav-close="true"]')) logs.mobileCloses += 1 })
      host.appendChild(sidebarSlot)
    }
    const stageHost = Object.assign(document.createElement('div'), { className: 'test-stage-host' }); host.appendChild(stageHost)
    const root = createRoot(stageHost); const uiStateStore = new UiStateStore({ autoBindUnload: false })
    let currentParams = { ...initialParams }; let setActiveExternal: ((n: boolean) => void) | null = null; let rerenderExternal: (() => void) | null = null; let unmounted = false

    function Wrapper() {
      const [params, setParamsState] = useState<Record<string, string>>(initialParams)
      navigate = (target, split) => {
        const [screen, search] = target.split('?')
        if (screen !== 'screen:builtin:notes/library' || split !== (options.isSplit === true)) return
        currentParams = Object.fromEntries(new URLSearchParams(search))
        setParamsState(currentParams)
      }
      const [tabActive, setTabActive] = useState<boolean>(options.initialActive !== false)
      const [, setTick] = useState(0); setActiveExternal = setTabActive; rerenderExternal = () => setTick((n) => n + 1)
      const setParams = (patch: Record<string, string | undefined>, opts?: { push?: boolean }) => {
        logs.paramUpdates.push({ patch, ...(opts?.push !== undefined ? { push: opts.push } : {}) })
        setParamsState((prev) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(patch)) { if (v === undefined || v === '') delete next[k]; else next[k] = v }
          currentParams = next; return next
        })
      }
      const injectedFrame: ScreenHostState = observedFrame
        ? { hosted: true, active: tabActive, headerActionsSlot: topbarActionsSlot, headerTitleSlot, onHeaderTitleClaimChange: (claimed, opts) => logs.titleClaims.push({ claimed, hideIcon: opts?.hideIcon === true }), sidebarSlot, sidebarPluginId: 'builtin:notes', onTabMetaChange: (m) => logs.tabMetaUpdates.push(m), setBeforeTabClose: (h) => { beforeTabCloseHandler = h }, onPinTab: () => { logs.pinCount += 1 }, onCloseTab: (o) => logs.closeTabCalls.push(o) }
        : options.hostedSidebar === true
          ? { hosted: true, sidebarSlot, sidebarPluginId: 'builtin:notes', onSidebarClaimChange: (claimed, label) => logs.sidebarClaims.push({ claimed, ...(label !== undefined ? { label } : {}) }), closeMobileSidebar: () => { logs.mobileCloses += 1 } }
          : { hosted: false }
      const screenHostValue: ScreenHostState = followNavigation ? {
        ...injectedFrame,
        setBeforeTabClose: (handler) => { beforeTabCloseHandler = handler },
        onCloseTab: (opts) => {
          void Promise.resolve(opts?.force || beforeTabCloseHandler?.() || beforeTabCloseHandler === null).then((allowed) => {
            if (allowed) navigate('screen:builtin:notes/library', options.isSplit === true)
          })
        },
      } : injectedFrame
      const screenNode = e(components.NotesLibraryScreen, {
        pluginId: 'builtin:notes', screenId: 'library', isSplit: options.isSplit === true, params, setParams,
        inlineDialog: true, editorLoader: activeEditorLoader, ...(options.autoSaveDelayMs !== undefined ? { autoSaveDelayMs: options.autoSaveDelayMs } : {}),
      })
      return e(UiStateProvider, { store: uiStateStore }, e(UiStateScope, { owner: NOTES_UI_STATE_OWNER, lockOwner: true },
        e(ScreenHostContext.Provider, { value: screenHostValue }, e(PluginClientHostContext.Provider, { value: port },
          e(PluginClientContext.Provider, { value: ctx }, e(ScreenParamsContext.Provider, { value: { isSplit: options.isSplit === true, params, setParams } },
            e(ScreenTopbarNavigationContext.Provider, { value: options.hostNavigation ?? {} },
              options.wrapInActivity === true ? e(KeepAliveBoundary, { active: tabActive, children: screenNode }) : screenNode)))))))
    }
    await act(async () => { root.render(options.strictMode === true ? e(React.StrictMode, null, e(Wrapper)) : e(Wrapper)) })
    return {
      host, stageHost, sidebarSlot, topbarActionsSlot: topbarActionsSlot!, headerTitleSlot,
      getParams: () => currentParams, getBeforeTabClose: () => beforeTabCloseHandler,
      setActive: async (next: boolean) => { await act(async () => setActiveExternal?.(next)); await settle() },
      rerender: async () => { await act(async () => rerenderExternal?.()); await settle() },
      unmount: () => { if (unmounted) return; unmounted = true; act(() => root.unmount()); uiStateStore.dispose(); host.remove() },
    }
  }
  const mountHost = async (params: Record<string, string> = {}, uiState?: UiStateStore) => {
    const [
      { seedPluginClientModule }, { HostStoreProviders }, { useLocationTargets },
      { ScreenWindowStage }, { ScreenHost }, { RightStageShell },
      { WorkspaceTabBar }, { ScreenSidebarSlotProvider }, { Sidebar },
    ] = await Promise.all([
      import('../../src/lib/plugin-client.js'), import('./host-store.js'), import('../../src/lib/store-context.js'),
      import('../../src/screens/ScreenWindowStage.js'), import('../../src/screens/ScreenHost.js'), import('../../src/conversation/RightStageShell.js'),
      import('../../src/shell/WorkspaceTabBar.js'), import('../../src/shell/ScreenSidebarSlotProvider.js'), import('../../src/shell/Sidebar.js'),
    ])
    const hash = `notes-test-${++hostModuleSequence}`
    const contributions: PluginUiContribution[] = [{
      pluginId: NOTES_HOST_PLUGIN, surface: 'screen', spec: {
        id: 'library', label: 'Notes', icon: 'book-open',
        workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
        client: { module: NOTES_HOST_MODULE, export: 'NotesLibraryScreen' },
      },
    }]
    function NotesClient(props: Partial<ScreenProps>) {
      return e(PluginClientHostContext.Provider, { value: port }, e(PluginClientContext.Provider, { value: ctx },
        e(components.NotesLibraryScreen, { ...props, inlineDialog: true, editorLoader: activeEditorLoader, autoSaveDelayMs: options.autoSaveDelayMs })))
    }
    seedPluginClientModule(NOTES_HOST_PLUGIN, NOTES_HOST_MODULE, { NotesLibraryScreen: NotesClient }, hash)
    const target = noteScreenTarget(params)
    const split = options.isSplit === true
    const store = makeTestStore({
      localePreference: options.locale ?? 'en', plugins: [makePlugin({ id: NOTES_HOST_PLUGIN, clientHashes: { [NOTES_HOST_MODULE]: hash } })],
      uiState, uiContributions: contributions, primaryTarget: split ? { kind: 'overview' } : target,
      ...(split ? { rightTarget: target, rightCollapsed: false, focusedPanel: 'split' } : {}),
    })
    navigateHost = (next, opts) => store.actions.openTarget(next, opts)
    closeHost = (next, opts) => store.actions.closeTarget(next, opts)
    function NotesStages() {
      const { primaryTarget } = useLocationTargets()
      return e(ScreenSidebarSlotProvider, null, e('div', { className: 'helmx-shell' },
        !split && options.hostedSidebar ? e(Sidebar) : null,
        e('main', { className: 'helmx-main-stage' }, split
          ? e(RightStageShell, { inline: true, activeConversationId: undefined, renderTargetPane: (entry, frame) => entry.kind === 'screen'
              ? e(ScreenHost, { ...frame, pluginId: entry.pluginId, screenId: entry.screenId, targetOverride: entry, isSplit: true }) : null })
          : e(React.Fragment, null, e(WorkspaceTabBar), e('div', { className: 'helmx-primary-pane', 'data-helmx-panel': 'primary' },
            e(ScreenWindowStage, { activeScreenTarget: primaryTarget.kind === 'screen' ? primaryTarget : null }))))))
    }
    const stage = e(HostStoreProviders, { value: store }, e(TooltipProvider, null, e(NotesStages)))
    const mounted = await mountDomRoot(options.strictMode ? e(React.StrictMode, null, stage) : stage)
    const pane = (): HTMLElement => {
      const selector = split ? '[data-right-frame-visible="true"]' : '[data-screen-frame-visible="true"]'
      const active = mounted.host.querySelector<HTMLElement>(selector)
      assert.ok(active, `missing active Notes frame (${selector})`)
      return active
    }
    const getParams = () => {
      const nav = store.getNavSlice()
      const active = split ? nav.rightTarget : nav.primaryTarget
      return active?.kind === 'screen' ? active.params ?? {} : {}
    }
    return {
      host: mounted.host, store, pane, getParams,
      openNote: async (path?: string, tabMode: 'pinned' | 'preview' = 'pinned') => {
        await act(async () => store.actions.openTarget(noteScreenTarget(path ? { path } : {}), { split, tabMode }))
      },
      unmount: () => { mounted.unmount(); store.dispose() },
    }
  }
  const calls = (actionId: string, path?: string) => logs.actions.filter(call =>
    call.actionId === actionId && (path === undefined || call.input['path'] === path))
  return { logs, port, ctx, mount, mountHost, calls }
}

export function createNotesMemoryActions(opts: {
  notes?: Record<string, SampleNoteFixture>; index?: SampleIndex; shaPrefix?: string
  beforeSave?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => Promise<void> | void
  onSave?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onRename?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onCreate?: (input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
  onAction?: (actionId: string, input: Record<string, unknown>, store: Record<string, SampleNoteFixture>) => unknown
} = {}) {
  const noteStore = opts.notes ?? structuredClone(SAMPLE_NOTES)
  const indexData = opts.index ?? structuredClone(SAMPLE_INDEX)
  let [saveSeq, createSeq] = [0, 0]
  const shaPrefix = opts.shaPrefix ?? 'sha-saved'

  const pending = new Map<string, Promise<void>>()
  const holdNext = (action: 'read' | 'save' | 'rename') => {
    assert.ok(!pending.has(action), `Already waiting for ${action}`)
    const gate = createDeferred<void>()
    pending.set(action, gate.promise)
    return gate
  }
  const onAction = async (actionId: string, input: Record<string, unknown>): Promise<unknown> => {
    const gate = pending.get(actionId)
    if (gate) {
      pending.delete(actionId)
      await gate
    }
    const custom = opts.onAction ? await opts.onAction(actionId, input, noteStore) : undefined
    if (custom !== undefined) return custom
    if (actionId === 'index') {
      const base = structuredClone(indexData)
      for (const [p, doc] of Object.entries(noteStore)) if (!base.notes.some((n) => n.path === p)) {
        base.notes.unshift({ path: p, title: doc.title, excerpt: '', modifiedAt: doc.modifiedAt, size: doc.size, folder: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '' })
      }
      return base
    }
    if (actionId === 'read') return structuredClone(noteStore[String(input['path'] ?? '')])
    if (actionId === 'save') {
      if (opts.onSave) return opts.onSave(input, noteStore)
      if (opts.beforeSave) await opts.beforeSave(input, noteStore)
      const [p, content, sha] = [String(input['path'] ?? ''), String(input['content'] ?? ''), `${shaPrefix}-${++saveSeq}`]
      noteStore[p] = { ...noteStore[p]!, content, ...noteLineMeta(content), sha256: sha }
      return { path: p, content, sha256: sha, modifiedAt: MODIFIED_OVERVIEW_MS + saveSeq * 1000, size: content.length }
    }
    if (actionId === 'rename') {
      if (opts.onRename) return opts.onRename(input, noteStore)
      const [oldPath, titleIn, newPathIn] = [String(input['path'] ?? ''), typeof input['title'] === 'string' ? input['title'].trim() : '', typeof input['newPath'] === 'string' ? input['newPath'].trim() : '']
      const dir = oldPath.includes('/') ? `${oldPath.slice(0, oldPath.lastIndexOf('/'))}/` : ''
      const newPath = newPathIn || `${dir}${titleIn}.md`
      const title = titleIn || (newPath.split('/').at(-1) ?? newPath).replace(/\.md$/i, '')
      const folder = newPath.includes('/') ? newPath.slice(0, newPath.lastIndexOf('/')) : ''
      const prev = noteStore[oldPath]!; delete noteStore[oldPath]; noteStore[newPath] = { ...prev, path: newPath, title }
      indexData.notes = indexData.notes.map((n) => (n.path === oldPath ? { ...n, path: newPath, title, folder } : n))
      return { oldPath, path: newPath, title, updatedLinks: [], sha256: prev.sha256, modifiedAt: MODIFIED_OVERVIEW_MS + 2000, size: prev.content.length }
    }
    if (actionId === 'create') {
      if (opts.onCreate) return opts.onCreate(input, noteStore)
      const folder = String(input['folder'] ?? '').trim() || 'inbox/2026-12'
      const newPath = `${folder}/note-${++createSeq}.md`
      const doc = makeNoteFixture(newPath, `note-${createSeq}`, '---\ntitle: ""\n---\n\n', { modifiedAt: MODIFIED_OVERVIEW_MS + createSeq * 1000, sha256: `sha-new-${createSeq}` })
      noteStore[newPath] = doc; return structuredClone(doc)
    }
    return actionId === 'history' ? { gitAvailable: true, canInitGit: false, entries: [] } : {}
  }
  return { noteStore, indexData, onAction, holdNext, getSaveSeq: () => saveSeq, getCreateSeq: () => createSeq }
}

export type NotesHarness = ReturnType<typeof createHarness>
export type NotesMounted = Awaited<ReturnType<NotesHarness['mount']>>
export async function withNotesMounted<T>(
  options: NotesHarnessOptions & { metaRev?: number }, initialParams: Record<string, string>,
  fn: (ctx: NotesMounted & { harness: NotesHarness }) => T | Promise<T>,
): Promise<T> {
  if (options.metaRev !== undefined) setBuiltinClientStub({ docs: { meta: { rev: options.metaRev } }, conversations: options.conversations ?? [] })
  const harness = createHarness(options)
  const mounted = await harness.mount(initialParams)
  try { return await fn({ ...mounted, harness }) } finally { mounted.unmount() }
}

export async function withNotesHost<T>(
  options: NotesHarnessOptions & { metaRev?: number }, params: Record<string, string>,
  fn: (host: Awaited<ReturnType<NotesHarness['mountHost']>> & { harness: NotesHarness }) => T | Promise<T>,
): Promise<T> {
  if (options.metaRev !== undefined) setBuiltinClientStub({ docs: { meta: { rev: options.metaRev } }, conversations: options.conversations ?? [] })
  const harness = createHarness(options)
  const mounted = await harness.mountHost(params)
  try { return await fn({ ...mounted, harness }) } finally { mounted.unmount() }
}
