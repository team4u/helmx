/**
 * Android fires its own `contextmenu` for a long-press in addition to the one our touch long-press dispatches.
 * Both go through the same `useContextMenuTrigger` handler, so a second `contextmenu` that arrives while the
 * menu it just opened is still up is treated as the same gesture instead of re-mounting the point menu.
 */
import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent } from 'react'

export const CONTEXT_MENU_OPEN_DEDUPE_MS = 350

export function useGestureDedupedContextMenu(
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void,
  isMenuOpen: boolean,
): (event: ReactMouseEvent<HTMLElement>) => void {
  const openedAtRef = useRef(Number.NEGATIVE_INFINITY)
  const latest = useRef({ onContextMenu, isMenuOpen })
  latest.current = { onContextMenu, isMenuOpen }
  useEffect(() => { if (isMenuOpen) openedAtRef.current = performance.now() }, [isMenuOpen])
  return useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (latest.current.isMenuOpen && performance.now() - openedAtRef.current < CONTEXT_MENU_OPEN_DEDUPE_MS) return
    latest.current.onContextMenu(event)
  }, [])
}
