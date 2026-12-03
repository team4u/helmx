/**
 * Shared focus hand-off for Radix dialog surfaces (DialogContent / ModalDialog).
 *
 * Why: Radix ≥ 1.3 closes a modal by re-focusing `DialogTrigger` only. Helmx
 * dialogs and detail drawers are URL-driven and rendered without a trigger, so
 * closing them dropped focus to `<body>` and forced keyboard users to Tab from
 * the top of the document again. These helpers remember the element focused
 * right before the surface opened and restore it on close unless the consumer
 * handles the close itself (by calling `preventDefault()`).
 */
import { useCallback, useRef } from 'react'

export interface DialogFocusReturnOptions {
  /** Consumer open-focus override; when omitted the container is focused (only if `focusContainerOnOpen`). */
  onOpenAutoFocus?: (event: Event) => void
  /** Consumer close-focus override; when it prevents default the previous element is not restored. */
  onCloseAutoFocus?: (event: Event) => void
  /** Whether the default open focus targets the container (modal surfaces) instead of the first tabbable. */
  focusContainerOnOpen: boolean
  /** Container focused by the default open behavior. */
  contentRef: React.RefObject<HTMLElement | null>
}

export interface DialogFocusReturnHandlers {
  onOpenAutoFocus: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
}

function readActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body ? active : null
}

export function useDialogFocusReturn(options: DialogFocusReturnOptions): DialogFocusReturnHandlers {
  const { onOpenAutoFocus, onCloseAutoFocus, focusContainerOnOpen, contentRef } = options
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      previouslyFocusedRef.current = readActiveElement()
      if (onOpenAutoFocus !== undefined) {
        onOpenAutoFocus(event)
        return
      }
      event.preventDefault()
      if (focusContainerOnOpen) contentRef.current?.focus({ preventScroll: true })
    },
    [onOpenAutoFocus, focusContainerOnOpen, contentRef],
  )

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      if (onCloseAutoFocus !== undefined) onCloseAutoFocus(event)
      if (event.defaultPrevented) return
      const previous = previouslyFocusedRef.current
      if (previous === null || !previous.isConnected) return
      event.preventDefault()
      previous.focus({ preventScroll: true })
    },
    [onCloseAutoFocus],
  )

  return { onOpenAutoFocus: handleOpenAutoFocus, onCloseAutoFocus: handleCloseAutoFocus }
}
