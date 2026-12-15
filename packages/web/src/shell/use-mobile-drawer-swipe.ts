import { useEffect, useRef, type RefObject } from 'react'
import {
  beginDrawerSwipe,
  endDrawerSwipe,
  hasActiveTextSelection,
  hasBlockingOverlay,
  isSwipeExcludedTarget,
  moveDrawerSwipe,
  type DrawerSwipeSession,
} from './mobile-drawer-gesture.js'

export interface UseMobileDrawerSwipeOptions {
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  sidebarOpen: boolean
  canOpenTabSwitcher?: boolean
  onOpenSidebar: () => void
  onCloseSidebar: () => void
  onOpenTabSwitcher?: () => void
}

export function useMobileDrawerSwipe({
  containerRef,
  enabled,
  sidebarOpen,
  canOpenTabSwitcher = false,
  onOpenSidebar,
  onCloseSidebar,
  onOpenTabSwitcher,
}: UseMobileDrawerSwipeOptions): void {
  const latestRef = useRef({ sidebarOpen, canOpenTabSwitcher, onOpenSidebar, onCloseSidebar, onOpenTabSwitcher })
  latestRef.current = { sidebarOpen, canOpenTabSwitcher, onOpenSidebar, onCloseSidebar, onOpenTabSwitcher }

  useEffect(() => {
    const el = containerRef.current
    if (!enabled || !el) return
    let session: DrawerSwipeSession | null = null
    const nowOf = (e: TouchEvent) => (e.timeStamp > 0 ? e.timeStamp : Date.now())

    const onStart = (e: TouchEvent) => {
      session = null
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (!touch) return
      const doc = el.ownerDocument
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      if (hasBlockingOverlay(doc) || hasActiveTextSelection(win) || isSwipeExcludedTarget(e.target, el)) return
      const cur = latestRef.current
      session = beginDrawerSwipe({
        x: touch.clientX,
        y: touch.clientY,
        timeMs: nowOf(e),
        viewportWidth: win?.innerWidth ?? el.clientWidth,
        activeSurface: cur.sidebarOpen ? 'sidebar' : 'none',
        canOpenTabSwitcher: cur.canOpenTabSwitcher && cur.onOpenTabSwitcher !== undefined,
      })
    }
    const onMove = (e: TouchEvent) => {
      if (!session) return
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (!touch) { session = null; return }
      session = moveDrawerSwipe(session, { x: touch.clientX, y: touch.clientY, timeMs: nowOf(e) })
      if (session.phase === 'canceled') session = null
    }
    const onEnd = (e: TouchEvent) => {
      const active = session
      session = null
      if (!active || hasBlockingOverlay(el.ownerDocument)) return
      const touch = e.changedTouches[0]
      const win = el.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
      const action = endDrawerSwipe(active, { x: touch?.clientX ?? active.lastX, y: touch?.clientY ?? active.lastY, timeMs: nowOf(e), hasNonCollapsedSelection: hasActiveTextSelection(win) })
      if (action === 'open-sidebar') latestRef.current.onOpenSidebar()
      else if (action === 'close-sidebar') latestRef.current.onCloseSidebar()
      else if (action === 'open-tab-switcher') latestRef.current.onOpenTabSwitcher?.()
    }
    const onCancel = () => { session = null }

    el.addEventListener('touchstart', onStart, { passive: true })
    el.addEventListener('touchmove', onMove, { passive: true })
    el.addEventListener('touchend', onEnd, { passive: true })
    el.addEventListener('touchcancel', onCancel, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onStart)
      el.removeEventListener('touchmove', onMove)
      el.removeEventListener('touchend', onEnd)
      el.removeEventListener('touchcancel', onCancel)
    }
  }, [containerRef, enabled])
}
