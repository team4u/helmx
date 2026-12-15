/** Mobile soft-keyboard & visualViewport synchronization hook for ComposerInputShell. */
import { useEffect, useState } from 'react'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'

const COMPOSER_POPOVER_SELECTOR = '.composer-history-popover, .composer-model-popover, .composer-popover, [data-composer-keyboard-scope="true"]'
const NON_TEXT_INPUT_TYPES = new Set(['button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit'])
let activeKeyboardOwners = 0

export function isComposerTextInputElement(el: Element | null, composerBoxEl: HTMLElement | null): boolean {
  if (el === null) return false
  const tag = el.tagName
  const isEditable = tag === 'TEXTAREA' || (tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has((el.getAttribute('type') ?? 'text').toLowerCase())) || (el as HTMLElement).isContentEditable === true
  if (!isEditable) return false
  return (composerBoxEl !== null && composerBoxEl.contains(el)) || (typeof el.closest === 'function' && el.closest(COMPOSER_POPOVER_SELECTOR) !== null)
}

export const isSoftKeyboardLikelyOpen = (innerHeight: number, visualViewportHeight: number, isNarrowOrTouch: boolean, inputFocused: boolean): boolean =>
  isNarrowOrTouch && inputFocused && Number.isFinite(innerHeight) && Number.isFinite(visualViewportHeight) && visualViewportHeight > 0 && innerHeight - visualViewportHeight >= 100

export interface UseComposerViewportOptions { readonly shellRef: { current: HTMLElement | null }; readonly composerBoxRef: { current: HTMLElement | null } }
export interface UseComposerViewportResult { readonly keyboardOpen: boolean; readonly viewportHeight: number | null }

export function useComposerViewport({ shellRef, composerBoxRef }: UseComposerViewportOptions): UseComposerViewportResult {
  const isMobile = useIsMobileViewport()
  const [inputFocused, setInputFocused] = useState(false)
  const [state, setState] = useState<UseComposerViewportResult>({ keyboardOpen: false, viewportHeight: null })

  useEffect(() => {
    if (typeof document === 'undefined') return
    const syncFocus = (candidate: Element | null): void => {
      const shellEl = shellRef.current
      const active = shellEl !== null && shellEl.isConnected && isElementVisibleInDocument(shellEl, { checkInert: true }) && shellEl.closest('[inert], [aria-hidden="true"]') === null
      const next = active && isComposerTextInputElement(candidate, composerBoxRef.current)
      setInputFocused((p) => (p === next ? p : next))
    }
    syncFocus(document.activeElement)
    const onIn = (e: FocusEvent): void => syncFocus(e.target instanceof Element ? e.target : document.activeElement)
    const onOut = (e: FocusEvent): void => {
      if (e.relatedTarget instanceof Element) syncFocus(e.relatedTarget)
      else setInputFocused((p) => (p ? false : p))
    }
    document.addEventListener('focusin', onIn); document.addEventListener('focusout', onOut)
    return () => { document.removeEventListener('focusin', onIn); document.removeEventListener('focusout', onOut) }
  }, [shellRef, composerBoxRef])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const vv = window.visualViewport
    const isNarrowOrTouch = isMobile || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
    const sync = (): void => {
      const vvHeight = vv?.height ?? window.innerHeight
      const rounded = Math.round(vvHeight)
      const open = isSoftKeyboardLikelyOpen(window.innerHeight, vvHeight, isNarrowOrTouch, inputFocused)
      setState((p) => (p.keyboardOpen === open && p.viewportHeight === (open ? rounded : null) ? p : { keyboardOpen: open, viewportHeight: open ? rounded : null }))
      if (shellRef.current !== null) {
        if (open) shellRef.current.style.setProperty('--composer-vvh', `${rounded}px`)
        else shellRef.current.style.removeProperty('--composer-vvh')
      }
    }
    sync()
    window.addEventListener('resize', sync)
    vv?.addEventListener('resize', sync); vv?.addEventListener('scroll', sync)
    return () => {
      window.removeEventListener('resize', sync)
      vv?.removeEventListener('resize', sync); vv?.removeEventListener('scroll', sync)
      shellRef.current?.style.removeProperty('--composer-vvh')
    }
  }, [isMobile, inputFocused, shellRef])

  useEffect(() => {
    if (!state.keyboardOpen || typeof document === 'undefined') return
    activeKeyboardOwners += 1
    document.documentElement.setAttribute('data-helmx-keyboard-open', 'true')
    if (state.viewportHeight !== null) document.documentElement.style.setProperty('--composer-vvh', `${state.viewportHeight}px`)
    return () => {
      activeKeyboardOwners = Math.max(0, activeKeyboardOwners - 1)
      if (activeKeyboardOwners === 0) {
        document.documentElement.removeAttribute('data-helmx-keyboard-open')
        document.documentElement.style.removeProperty('--composer-vvh')
      }
    }
  }, [state.keyboardOpen, state.viewportHeight])

  return state
}
