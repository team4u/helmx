import { useContext, useEffect } from 'react'
import { matchesPaneShortcut } from '@helmx/plugin-client'
import { matchesVisiblePaneShortcut, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'

const focusRequestListeners = new WeakMap<object, () => void>()

export function registerComposerFocusRequestListener(ref: object, listener: (() => void) | null): void {
  if (listener === null) focusRequestListeners.delete(ref)
  else focusRequestListeners.set(ref, listener)
}

// A synchronous insert can commit a newer selection before the next animation frame.
const caretFrames = new WeakMap<HTMLTextAreaElement, { frame: number; caret: number }>()
export function takePendingCaret(el: HTMLTextAreaElement): number | undefined {
  const pending = caretFrames.get(el)
  if (!pending) return
  cancelAnimationFrame(pending.frame)
  caretFrames.delete(el)
  return pending.caret
}

export function focusWithCaret(el: HTMLTextAreaElement, caret: number): void {
  try { el.focus() } catch { /* ignore when unmounted */ }
  takePendingCaret(el)
  const frame = requestAnimationFrame(() => {
    caretFrames.delete(el)
    if (!el.isConnected) return
    const active = el.ownerDocument.activeElement
    if (active !== null && active !== el && active !== el.ownerDocument.body && active !== el.ownerDocument.documentElement) return
    el.focus()
    el.setSelectionRange(caret, caret)
  })
  caretFrames.set(el, { frame, caret })
}

export function focusComposerInput(ref: { current: HTMLTextAreaElement | null }, pos?: 'start' | 'end'): boolean {
  focusRequestListeners.get(ref)?.()
  const el = ref.current
  if (el === null || !el.isConnected || el.disabled) return false
  try { el.focus({ preventScroll: true }) } catch { return false }
  if (pos !== undefined) {
    takePendingCaret(el)
    const caret = pos === 'end' ? el.value.length : 0
    el.setSelectionRange(caret, caret)
  }
  return true
}

export function focusComposerInputWithCaret(ref: { current: HTMLTextAreaElement | null }, caret: number): void {
  focusRequestListeners.get(ref)?.()
  if (ref.current !== null) focusWithCaret(ref.current, caret)
}

export interface FocusComposerShortcutTarget {
  readonly focusFirstSlot: () => void
  readonly getRootElement?: () => HTMLElement | null
}
interface FocusComposerShortcutOptions {
  textareaRef: { current: HTMLTextAreaElement | null }
  templateComposerRef?: { current: FocusComposerShortcutTarget | null }
  panel?: 'primary' | 'split'
  staged?: boolean
}

export function useFocusComposerShortcut({ textareaRef, templateComposerRef, panel = 'primary', staged = true }: FocusComposerShortcutOptions): void {
  const paneId = useContext(PaneShortcutContext)
  useEffect(() => {
    if (!staged || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (event.defaultPrevented || detail?.action !== 'focus-composer') return
      const el = textareaRef.current
      if (el !== null && el.isConnected && !el.disabled) {
        if (!matchesVisiblePaneShortcut(el, detail, panel, paneId)) return
        el.focus({ preventScroll: true })
        if (el.ownerDocument.activeElement === el) event.preventDefault()
        return
      }
      const handle = templateComposerRef?.current ?? null
      if (handle === null) return
      const rootEl = handle.getRootElement?.() ?? null
      if (rootEl !== null ? !matchesVisiblePaneShortcut(rootEl, detail, panel, paneId) : !matchesPaneShortcut(null, detail, panel, paneId)) return
      handle.focusFirstSlot()
      if (rootEl?.contains(rootEl.ownerDocument.activeElement)) event.preventDefault()
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [textareaRef, templateComposerRef, panel, paneId, staged])
}
