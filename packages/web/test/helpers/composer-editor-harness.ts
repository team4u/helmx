/**
 * Shared DOM helpers for interacting with the WYSIWYG ProseMirror composer
 * (`<MarkdownEditor variant="composer" promptSafe />`) across `@helmx/web` tests.
 */
import { act } from 'react'
import { waitForCondition } from './dom-harness.js'

const COMPOSER_EDITABLE_SELECTOR = '.helmx-md-prosemirror[data-composer-draft-managed="true"]'

function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform)
}

/** Find a visible, mounted composer ProseMirror root within `container`. */
export function findVisibleComposerEditor(
  container: ParentNode = document,
  selector = COMPOSER_EDITABLE_SELECTOR,
): HTMLElement | null {
  const candidates = container.querySelectorAll<HTMLElement>(selector)
  for (const el of candidates) {
    if (el.closest('.helmx-md-host--hidden') === null) {
      return el
    }
  }
  return null
}

/** Wait until a visible, mounted composer ProseMirror root is present and return it. */
export async function waitForComposerEditor(
  container: ParentNode = document,
  selector = COMPOSER_EDITABLE_SELECTOR,
): Promise<HTMLElement> {
  await waitForCondition(() => findVisibleComposerEditor(container, selector) !== null)
  const el = findVisibleComposerEditor(container, selector)
  if (el === null) {
    throw new Error(`Composer WYSIWYG editor not mounted: ${selector}`)
  }
  return el
}

function extractNodeText(node: Node): string {
  if (node.nodeType === 3) {
    return node.textContent ?? ''
  }
  if (!(node instanceof Element)) return ''
  if (node.tagName === 'BR') {
    return node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n'
  }
  if (node.tagName === 'UL' || node.tagName === 'OL') {
    return Array.from(node.children)
      .map((child) => extractNodeText(child))
      .join('\n')
  }
  let out = ''
  for (const child of node.childNodes) {
    out += extractNodeText(child)
  }
  return out
}

/** Read plain text from a mounted ProseMirror composer DOM element. */
export function readComposerText(pm: HTMLElement): string {
  if (pm.getAttribute('data-empty') === 'true') return ''
  const children = Array.from(pm.children)
  if (children.length === 0) return pm.textContent ?? ''
  return children.map((child) => extractNodeText(child)).join('\n\n')
}

function dispatchPlainTextPaste(pm: HTMLElement, text: string): void {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: {
      files: [],
      items: [],
      getData: (mime: string) => (mime === 'text/plain' || mime === 'text' ? text : ''),
    },
  })
  pm.dispatchEvent(ev)
}

/** Replace the entire composer draft text via standard keyboard select-all + paste/backspace events. */
export function setComposerText(pm: HTMLElement, text: string): void {
  pm.focus()
  const mac = isApplePlatform()
  pm.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'a',
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    }),
  )
  if (text === '') {
    pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
    return
  }
  dispatchPlainTextPaste(pm, text)
}

/** Insert plain text at the current ProseMirror selection via a standard paste event. */
export function appendComposerText(pm: HTMLElement, text: string): void {
  pm.focus()
  if (text === '') return
  dispatchPlainTextPaste(pm, text)
}

function resolveTextPoint(root: HTMLElement, targetOffset: number): { node: Node; offset: number } {
  const walker = document.createTreeWalker(root, 4)
  let remaining = Math.max(0, targetOffset)
  let lastText: Text | null = null
  let current = walker.nextNode() as Text | null
  while (current !== null) {
    lastText = current
    const len = current.data.length
    if (remaining <= len) {
      return { node: current, offset: remaining }
    }
    remaining -= len
    current = walker.nextNode() as Text | null
  }
  if (lastText !== null) {
    return { node: lastText, offset: lastText.data.length }
  }
  const target = root.firstElementChild ?? root
  return { node: target, offset: 0 }
}

/** Focus `pm`, set the DOM Selection range by character offset, and notify ProseMirror's DOMObserver. */
export function setComposerSelection(pm: HTMLElement, startOffset: number, endOffset = startOffset): void {
  pm.focus()
  const sel = window.getSelection()
  if (sel === null) return
  const start = resolveTextPoint(pm, startOffset)
  const end = resolveTextPoint(pm, endOffset)
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  sel.removeAllRanges()
  sel.addRange(range)
  document.dispatchEvent(new Event('selectionchange'))
}

/** Async act wrapper for `setComposerText`. */
export async function typeComposerText(pm: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    setComposerText(pm, text)
  })
}
