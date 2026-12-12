/**
 * Cmd/Ctrl+Enter submit for edit drawers: a window-level listener (only while
 * `open`) plus the returned handler for `MarkdownEditor.onEditorKeyDown`, which
 * marks the chord handled so the event never reaches the window listener twice.
 * IME composition Enter belongs to the input method and never submits.
 *
 * Pure `.ts` hook module (Fast Refresh friendly).
 */
import { useCallback, useEffect, useRef } from 'react'
import { isImeComposingEvent } from '@helmx/ui'

export function useModEnterSubmit(open: boolean, canSubmit: () => boolean, submit: () => void): (event: KeyboardEvent, stopPropagation?: boolean) => boolean {
  const canSubmitRef = useRef(canSubmit)
  canSubmitRef.current = canSubmit
  const submitRef = useRef(submit)
  submitRef.current = submit

  const tryShortcut = useCallback((event: KeyboardEvent, stopPropagation = false): boolean => {
    if (!(event.metaKey || event.ctrlKey) || event.key !== 'Enter' || isImeComposingEvent(event)) return false
    if (!canSubmitRef.current()) return false
    event.preventDefault()
    if (stopPropagation) event.stopPropagation()
    submitRef.current()
    return true
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.defaultPrevented) tryShortcut(event)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, tryShortcut])

  return tryShortcut
}
