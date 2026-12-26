/** Mobile soft-keyboard & visualViewport synchronization hook for ComposerInputShell. */
import { useEffect, type RefObject } from 'react'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'

const COMPOSER_POPOVER_SELECTOR = '.composer-history-popover, .composer-model-popover, .composer-popover, [data-composer-keyboard-scope="true"]'
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])
const activeKeyboardOwners = new Set<HTMLElement>()

export function isComposerTextInputElement(el: Element | null, composerBoxEl: HTMLElement | null): boolean {
  if (el === null) return false
  const tag = el.tagName
  const isEditable = tag === 'TEXTAREA' || (tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has((el.getAttribute('type') ?? 'text').toLowerCase())) || (el as HTMLElement).isContentEditable === true
  if (!isEditable) return false
  return (composerBoxEl !== null && composerBoxEl.contains(el)) || (typeof el.closest === 'function' && el.closest(COMPOSER_POPOVER_SELECTOR) !== null)
}

export const isSoftKeyboardLikelyOpen = (innerHeight: number, visualViewportHeight: number, isNarrowOrTouch: boolean, inputFocused: boolean): boolean =>
  isNarrowOrTouch && inputFocused && Number.isFinite(innerHeight) && Number.isFinite(visualViewportHeight) && visualViewportHeight > 0 && innerHeight - visualViewportHeight >= 100

export function useComposerViewport(
  shellRef: RefObject<HTMLElement | null>, composerBoxRef: RefObject<HTMLElement | null>, narrowOrTouch: boolean,
): void {
  useEffect(() => {
    const shell = shellRef.current
    if (!shell || typeof window === 'undefined') return
    const root = shell.ownerDocument.documentElement
    const vv = window.visualViewport
    let focused = false
    let displayed: number | undefined
    const release = () => {
      if (displayed === undefined) return
      displayed = undefined
      shell.style.removeProperty('--composer-vvh')
      if (activeKeyboardOwners.delete(shell) && !activeKeyboardOwners.size) {
        root.removeAttribute('data-helmx-keyboard-open')
        root.style.removeProperty('--composer-vvh')
      }
    }
    const sync = () => {
      const height = vv?.height ?? window.innerHeight
      if (!isSoftKeyboardLikelyOpen(window.innerHeight, height, narrowOrTouch, focused)) return release()
      if (displayed === Math.round(height)) return
      displayed = Math.round(height)
      activeKeyboardOwners.add(shell)
      root.setAttribute('data-helmx-keyboard-open', 'true')
      const value = `${displayed}px`
      shell.style.setProperty('--composer-vvh', value)
      root.style.setProperty('--composer-vvh', value)
    }
    const focus = (candidate: EventTarget | null) => {
      focused = candidate instanceof Element && isComposerTextInputElement(candidate, composerBoxRef.current) &&
        shell.isConnected && isElementVisibleInDocument(shell, { checkInert: true }) && !shell.closest('[inert], [aria-hidden="true"]')
      sync()
    }
    const onIn = (event: FocusEvent) => focus(event.target instanceof Element ? event.target : document.activeElement)
    const onOut = (event: FocusEvent) => focus(event.relatedTarget)
    focus(document.activeElement)
    document.addEventListener('focusin', onIn)
    document.addEventListener('focusout', onOut)
    window.addEventListener('resize', sync)
    vv?.addEventListener('resize', sync)
    vv?.addEventListener('scroll', sync)
    return () => {
      document.removeEventListener('focusin', onIn)
      document.removeEventListener('focusout', onOut)
      window.removeEventListener('resize', sync)
      vv?.removeEventListener('resize', sync)
      vv?.removeEventListener('scroll', sync)
      release()
    }
  }, [shellRef, composerBoxRef, narrowOrTouch])
}
