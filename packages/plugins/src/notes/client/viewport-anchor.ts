/**
 * DOM block-level viewport anchor capture & restoration for seamless
 * Reading <-> Editing transitions in `builtin:notes`.
 */
import {
  captureMarkdownViewport, collectMarkdownBlocks, parseMarkdownViewport, restoreMarkdownViewport,
  type MarkdownViewport, type MarkdownViewportBlock,
} from '@helmx/plugin-client'

export interface NoteViewportSnapshot extends MarkdownViewport {
  readonly sourceMode: 'read' | 'edit'
  readonly selection?: NoteViewportSelection
}
interface NoteSelectionPoint {
  readonly tag: string
  readonly textKey: string
  readonly occurrence: number
  readonly textOffset: number
}
interface NoteViewportSelection {
  readonly start: NoteSelectionPoint
  readonly end: NoteSelectionPoint
  readonly text: string
}
export interface NoteViewportRestoreResult {
  readonly matchedBlockEl: HTMLElement | null
  readonly scrollerRect: DOMRect
  readonly toolbarHeight: number
  readonly appliedScrollTop: number
}
export interface NoteViewportFocusTarget {
  readonly point: { readonly clientX: number; readonly clientY: number }
  readonly avoidCodeBlockPreview: boolean
}
const lastReadingCaret = new WeakMap<HTMLElement, Range>()
const EXCLUDED_ANCESTOR_SELECTOR = '.md-frontmatter-card, .helmx-md-frontmatter, .helmx-md-codeblock-header, .notes-attachments-strip, .notes-backlinks, .notes-outline-popover, [data-note-block-controls]'
const TOP_EPS_PX = 4
const VISIBLE_MARGIN_PX = 4
const FOCUS_PROBE_PAD_PX = 12

const resolveProseRoot = (scroller: HTMLElement, mode: 'read' | 'edit'): HTMLElement | null =>
  scroller.querySelector<HTMLElement>(mode === 'read' ? '.notes-reader-prose-host' : '.helmx-md-prosemirror')

export function getEditingToolbarHeight(scroller: HTMLElement): number {
  const toolbar = scroller.querySelector<HTMLElement>('.helmx-md-toolbar')
  if (!toolbar) return 0
  const bounds = toolbar.getBoundingClientRect()
  const top = scroller.getBoundingClientRect().top
  return bounds.top <= top + 4 ? Math.max(0, bounds.bottom - top) : 0
}

const collectProseBlocks = (root: HTMLElement | null, revision?: unknown) => collectMarkdownBlocks(root, { exclude: EXCLUDED_ANCESTOR_SELECTOR, revision })

const textNodes = (element: HTMLElement): Text[] => {
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement
      return parent && !parent.closest(EXCLUDED_ANCESTOR_SELECTOR) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
    },
  })
  const nodes: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text)
  return nodes
}

function selectionPoint(blocks: readonly MarkdownViewportBlock[], node: Node, offset: number): NoteSelectionPoint | null {
  const block = blocks.reduce<MarkdownViewportBlock | undefined>((nearest, candidate) =>
    candidate.el.contains(node) && (!nearest || nearest.el.contains(candidate.el)) ? candidate : nearest, undefined)
  if (!block?.textKey) return null
  let textOffset = 0
  for (const text of textNodes(block.el)) {
    if (text === node) return { tag: block.tag, textKey: block.textKey, occurrence: block.occurrence, textOffset: textOffset + offset }
    if (node.nodeType !== 3) {
      const range = block.el.ownerDocument.createRange()
      range.setStart(node, offset)
      if (range.comparePoint(text, 0) === 0) return { tag: block.tag, textKey: block.textKey, occurrence: block.occurrence, textOffset }
    }
    textOffset += text.length
  }
  return node.nodeType !== 3 ? { tag: block.tag, textKey: block.textKey, occurrence: block.occurrence, textOffset } : null
}

export function recordNoteReadingCaret(scroller: HTMLElement, event: PointerEvent): void {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  const prose = resolveProseRoot(scroller, 'read')
  if (!prose?.contains(event.target) || event.target.closest('a, button, input, [data-note-block-controls]')) return
  const doc = scroller.ownerDocument
  const selection = doc.getSelection()
  if (selection && !selection.isCollapsed) { lastReadingCaret.delete(scroller); return }
  const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY)
  const range = position ? doc.createRange() : doc.caretRangeFromPoint?.(event.clientX, event.clientY)
  if (position && range) range.setStart(position.offsetNode, position.offset)
  if (range && prose.contains(range.startContainer)) lastReadingCaret.set(scroller, range)
}

export function recordNoteAnchorCaret(element: HTMLElement): void {
  const scroller = element.closest<HTMLElement>('.notes-reader-body')
  const text = textNodes(element)[0]
  if (!scroller || !text) return
  const range = element.ownerDocument.createRange()
  range.setStart(text, 0)
  range.collapse(true)
  lastReadingCaret.set(scroller, range)
}

function captureNoteSelection(scroller: HTMLElement, sourceMode: 'read' | 'edit', blocks: readonly MarkdownViewportBlock[]): NoteViewportSelection | undefined {
  const selection = scroller.ownerDocument.getSelection()
  const live = selection?.rangeCount && (sourceMode === 'edit' || !selection.isCollapsed) ? selection.getRangeAt(0) : null
  const range = live ?? (sourceMode === 'read' ? lastReadingCaret.get(scroller) : null)
  if (!range || !scroller.contains(range.startContainer) || !scroller.contains(range.endContainer)) return undefined
  if (!live && scroller.clientHeight > 0) {
    const caret = range.getBoundingClientRect?.()
    const viewport = scroller.getBoundingClientRect()
    if (caret && caret.height > 0 && (caret.bottom < viewport.top || caret.top > viewport.bottom)) {
      lastReadingCaret.delete(scroller)
      return undefined
    }
  }
  const start = selectionPoint(blocks, range.startContainer, range.startOffset)
  const end = selectionPoint(blocks, range.endContainer, range.endOffset)
  const text = range.toString()
  return start && end && text.length <= 16_000 ? { start, end, text } : undefined
}

export function resolveNoteEditorSelection(scroller: HTMLElement, selection: NoteViewportSelection): Range | null {
  const blocks = collectProseBlocks(resolveProseRoot(scroller, 'edit'))
  const point = (input: NoteSelectionPoint): { node: Text; offset: number } | undefined => {
    const block = blocks.find((item) => item.tag === input.tag && item.textKey === input.textKey && item.occurrence === input.occurrence)
    if (!block) return undefined
    let offset = input.textOffset
    for (const node of textNodes(block.el)) {
      if (offset <= node.length) return { node, offset }
      offset -= node.length
    }
    return undefined
  }
  const start = point(selection.start)
  const end = point(selection.end)
  if (!start || !end) return null
  const range = scroller.ownerDocument.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range.toString() === selection.text ? range : null
}

export function parseStoredNoteViewport(raw: unknown): NoteViewportSnapshot | undefined {
  const snapshot = parseMarkdownViewport(raw)
  return snapshot && (raw as NoteViewportSnapshot).sourceMode === 'read' ? { ...snapshot, sourceMode: 'read' } : undefined
}

export function captureNoteViewportSnapshot(scroller: HTMLElement | null, sourceMode: 'read' | 'edit', options?: { viewportOnly: boolean; revision?: unknown }): NoteViewportSnapshot | null {
  if (!scroller) return null
  const blocks = collectProseBlocks(resolveProseRoot(scroller, sourceMode), options?.revision)
  const inset = sourceMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const snapshot = captureMarkdownViewport(scroller, blocks, inset)
  const selection = options?.viewportOnly ? undefined : captureNoteSelection(scroller, sourceMode, blocks)
  return { ...snapshot, sourceMode, selection }
}

export function restoreNoteViewportSnapshot(scroller: HTMLElement | null, targetMode: 'read' | 'edit', snapshot: NoteViewportSnapshot): NoteViewportRestoreResult {
  if (!scroller) {
    return { matchedBlockEl: null, scrollerRect: { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect, toolbarHeight: 0, appliedScrollTop: 0 }
  }
  const scrollerRect = scroller.getBoundingClientRect()
  const toolbarHeight = targetMode === 'edit' ? getEditingToolbarHeight(scroller) : 0
  const matchedBlockEl = restoreMarkdownViewport(scroller, collectProseBlocks(resolveProseRoot(scroller, targetMode)), snapshot, toolbarHeight)
  return { matchedBlockEl, scrollerRect, toolbarHeight, appliedScrollTop: scroller.scrollTop }
}

export function computeEditorFocusTarget(restoreResult: NoteViewportRestoreResult, snapshot: NoteViewportSnapshot): NoteViewportFocusTarget | null {
  if (snapshot.scrollTop <= TOP_EPS_PX) return null
  const { matchedBlockEl, scrollerRect, toolbarHeight } = restoreResult
  const visibleTop = scrollerRect.top + toolbarHeight + FOCUS_PROBE_PAD_PX
  if (matchedBlockEl) {
    const rect = matchedBlockEl.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > scrollerRect.top + toolbarHeight + VISIBLE_MARGIN_PX) {
      return {
        point: {
          clientX: rect.left + Math.min(12, Math.max(2, rect.width / 4)),
          clientY: Math.max(visibleTop, Math.min(rect.bottom - 2, rect.top + Math.min(FOCUS_PROBE_PAD_PX, rect.height / 2))),
        },
        avoidCodeBlockPreview: true,
      }
    }
  }
  if (scrollerRect.width > 0 && scrollerRect.height > 0) {
    return { point: { clientX: scrollerRect.left + Math.min(48, Math.max(12, scrollerRect.width * 0.15)), clientY: visibleTop }, avoidCodeBlockPreview: true }
  }
  return null
}
