/**
 * Shared DOM helpers for interacting with the Composer plain `<textarea>`
 * (`textarea.composer-textarea[data-composer-draft-managed="true"]`) across `@helmx/web` tests.
 */
import { act } from 'react'
import { waitForCondition } from './dom-harness.js'

const COMPOSER_EDITABLE_SELECTOR = 'textarea.composer-textarea[data-composer-draft-managed="true"]'

function setNativeTextareaValue(ta: HTMLTextAreaElement, value: string): void {
  const proto = Object.getPrototypeOf(ta) as HTMLTextAreaElement | null
  const descriptor =
    (proto !== null ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined) ??
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
  if (descriptor?.set !== undefined) {
    descriptor.set.call(ta, value)
  } else {
    ta.value = value
  }
}

/** Find a mounted composer textarea within `container`. */
export function findVisibleComposerEditor(
  container: ParentNode = document,
  selector = COMPOSER_EDITABLE_SELECTOR,
): HTMLTextAreaElement | null {
  return container.querySelector<HTMLTextAreaElement>(selector)
}

/** Wait until a mounted composer textarea is present and return it. */
export async function waitForComposerEditor(
  container: ParentNode = document,
  selector = COMPOSER_EDITABLE_SELECTOR,
): Promise<HTMLTextAreaElement> {
  await waitForCondition(() => findVisibleComposerEditor(container, selector) !== null)
  const el = findVisibleComposerEditor(container, selector)
  if (el === null) {
    throw new Error(`Composer textarea not mounted: ${selector}`)
  }
  return el
}

/** Read plain text from a mounted composer textarea. */
export function readComposerText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement) return el.value
  return el.textContent ?? ''
}

/** Replace the entire composer textarea value and fire an input event for React. */
export function setComposerText(el: HTMLElement, text: string): void {
  if (!(el instanceof HTMLTextAreaElement)) {
    throw new Error('Expected composer HTMLTextAreaElement')
  }
  el.focus()
  setNativeTextareaValue(el, text)
  el.setSelectionRange(text.length, text.length)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Insert plain text at the current textarea selection and fire an input event for React. */
export function appendComposerText(el: HTMLElement, text: string): void {
  if (!(el instanceof HTMLTextAreaElement)) {
    throw new Error('Expected composer HTMLTextAreaElement')
  }
  el.focus()
  if (text === '') return
  const start = el.selectionStart ?? el.value.length
  const end = el.selectionEnd ?? start
  const next = `${el.value.slice(0, start)}${text}${el.value.slice(end)}`
  const caret = start + text.length
  setNativeTextareaValue(el, next)
  el.setSelectionRange(caret, caret)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** Focus the textarea and set its selection range by character offset. */
export function setComposerSelection(el: HTMLElement, startOffset: number, endOffset = startOffset): void {
  if (!(el instanceof HTMLTextAreaElement)) {
    throw new Error('Expected composer HTMLTextAreaElement')
  }
  el.focus()
  el.setSelectionRange(startOffset, endOffset)
}

/** Async act wrapper for `setComposerText`. */
export async function typeComposerText(el: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    setComposerText(el, text)
  })
}
