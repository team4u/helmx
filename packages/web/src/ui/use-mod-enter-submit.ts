import { useCallback, useEffect, useRef } from 'react'
import { isImeComposing } from '../lib/ime.js'

export function useModEnterSubmit(open: boolean, canSubmit: () => boolean, submit: () => void): (event: KeyboardEvent, stopPropagation?: boolean) => boolean {
  const canSubmitRef = useRef(canSubmit)
  canSubmitRef.current = canSubmit
  const submitRef = useRef(submit)
  submitRef.current = submit

  const tryShortcut = useCallback((event: KeyboardEvent, stopPropagation = false): boolean => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key !== 'Enter' || isImeComposing(event) || !canSubmitRef.current()) return false
    event.preventDefault()
    if (stopPropagation) event.stopPropagation()
    submitRef.current()
    return true
  }, [])

  useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => { if (!event.defaultPrevented) tryShortcut(event) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, tryShortcut])

  return tryShortcut
}
