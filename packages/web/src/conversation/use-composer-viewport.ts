/**
 * Mobile soft-keyboard & visualViewport synchronization hook for ComposerInputShell:
 * - Tracks `window.visualViewport` height when any composer-owned text input (main
 *   textarea, template slot inputs, or portalled history/model search inputs) is
 *   focused on narrow/coarse-pointer viewports;
 * - Writes `--composer-vvh` onto the `.composer-shell` container so completion and
 *   model popovers / expanded editor stay clipped within the visible viewport above
 *   the soft keyboard;
 * - Coordinates `data-helmx-keyboard-open="true"` on `document.documentElement` with
 *   host mobile bottom navigation (`@workspace`) so bottom chrome auto-collapses
 *   while typing on phones.
 *
 * Exports only hooks and pure functions (Fast Refresh safe, SSR safe).
 */
import { useEffect, useState } from 'react'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'

const KEYBOARD_SHRINK_THRESHOLD_PX = 100
const COARSE_POINTER_MEDIA_QUERY = '(pointer: coarse)'
const COMPOSER_POPOVER_SELECTOR =
  '.composer-history-popover, .composer-model-popover, .composer-popover, [data-composer-keyboard-scope="true"]'
const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

let activeKeyboardOwners = 0

function syncDocumentKeyboardAttr(open: boolean, viewportHeight: number | null): () => void {
  if (!open || typeof document === 'undefined') return () => {}
  activeKeyboardOwners += 1
  document.documentElement.setAttribute('data-helmx-keyboard-open', 'true')
  if (viewportHeight !== null) {
    document.documentElement.style.setProperty('--composer-vvh', `${viewportHeight}px`)
  }
  return () => {
    activeKeyboardOwners = Math.max(0, activeKeyboardOwners - 1)
    if (activeKeyboardOwners === 0) {
      document.documentElement.removeAttribute('data-helmx-keyboard-open')
      document.documentElement.style.removeProperty('--composer-vvh')
    }
  }
}

/** True when `el` is a text input owned by the composer box or one of its portalled popovers. */
export function isComposerTextInputElement(
  el: Element | null,
  composerBoxEl: HTMLElement | null,
): boolean {
  if (el === null) return false
  const tag = el.tagName
  const isEditable =
    tag === 'TEXTAREA' ||
    (tag === 'INPUT' && !NON_TEXT_INPUT_TYPES.has((el.getAttribute('type') ?? 'text').toLowerCase())) ||
    (el as HTMLElement).isContentEditable === true
  if (!isEditable) return false
  if (composerBoxEl !== null && composerBoxEl.contains(el)) return true
  return typeof el.closest === 'function' && el.closest(COMPOSER_POPOVER_SELECTOR) !== null
}

export function isSoftKeyboardLikelyOpen(
  innerHeight: number,
  visualViewportHeight: number,
  isNarrowOrTouch: boolean,
  inputFocused: boolean,
): boolean {
  if (!isNarrowOrTouch || !inputFocused) return false
  if (!Number.isFinite(innerHeight) || !Number.isFinite(visualViewportHeight)) return false
  return visualViewportHeight > 0 && innerHeight - visualViewportHeight >= KEYBOARD_SHRINK_THRESHOLD_PX
}

export interface UseComposerViewportOptions {
  readonly shellRef: { current: HTMLElement | null }
  readonly composerBoxRef: { current: HTMLElement | null }
}

export interface UseComposerViewportResult {
  readonly keyboardOpen: boolean
  readonly viewportHeight: number | null
}

export function useComposerViewport({
  shellRef,
  composerBoxRef,
}: UseComposerViewportOptions): UseComposerViewportResult {
  const isMobile = useIsMobileViewport()
  const [inputFocused, setInputFocused] = useState(false)
  const [state, setState] = useState<UseComposerViewportResult>({
    keyboardOpen: false,
    viewportHeight: null,
  })

  useEffect(() => {
    if (typeof document === 'undefined') return
    const isShellActive = (): boolean => {
      const shellEl = shellRef.current
      return (
        shellEl !== null &&
        shellEl.isConnected &&
        isElementVisibleInDocument(shellEl, { checkInert: true }) &&
        shellEl.closest('[inert], [aria-hidden="true"]') === null
      )
    }
    const syncActiveFocus = (candidate: Element | null): void => {
      const next = isShellActive() && isComposerTextInputElement(candidate, composerBoxRef.current)
      setInputFocused((prev) => (prev === next ? prev : next))
    }
    syncActiveFocus(document.activeElement)
    const onFocusIn = (e: FocusEvent): void => {
      syncActiveFocus(e.target instanceof Element ? e.target : document.activeElement)
    }
    const onFocusOut = (e: FocusEvent): void => {
      const related = e.relatedTarget instanceof Element ? e.relatedTarget : null
      if (related !== null) {
        syncActiveFocus(related)
        return
      }
      setInputFocused((prev) => (prev ? false : prev))
    }
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
    }
  }, [shellRef, composerBoxRef])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const vv = window.visualViewport
    const isCoarse =
      typeof window.matchMedia === 'function' && window.matchMedia(COARSE_POINTER_MEDIA_QUERY).matches
    const isNarrowOrTouch = isMobile || isCoarse

    const sync = (): void => {
      const vvHeight = vv?.height ?? window.innerHeight
      const rounded = Math.round(vvHeight)
      const open = isSoftKeyboardLikelyOpen(window.innerHeight, vvHeight, isNarrowOrTouch, inputFocused)
      setState((prev) =>
        prev.keyboardOpen === open && prev.viewportHeight === (open ? rounded : null)
          ? prev
          : { keyboardOpen: open, viewportHeight: open ? rounded : null },
      )
      const shellEl = shellRef.current
      if (shellEl !== null) {
        if (open) {
          shellEl.style.setProperty('--composer-vvh', `${rounded}px`)
        } else {
          shellEl.style.removeProperty('--composer-vvh')
        }
      }
    }

    sync()
    if (!vv) {
      window.addEventListener('resize', sync)
      return () => {
        window.removeEventListener('resize', sync)
        shellRef.current?.style.removeProperty('--composer-vvh')
      }
    }
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    window.addEventListener('resize', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
      shellRef.current?.style.removeProperty('--composer-vvh')
    }
  }, [isMobile, inputFocused, shellRef])

  useEffect(() => {
    return syncDocumentKeyboardAttr(state.keyboardOpen, state.viewportHeight)
  }, [state.keyboardOpen, state.viewportHeight])

  return state
}
