import { useEffect, useRef, type RefObject } from 'react'
import { moveHorizontalSwipe, type HorizontalSwipeSession } from '@helmx/ui'
import {
  beginDrawerSwipe,
  drawerSwipeAction,
  hasActiveTextSelection,
  hasBlockingOverlay,
  isSwipeExcludedTarget,
} from './mobile-drawer-gesture.js'

export interface UseMobileDrawerSwipeOptions {
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  sidebarOpen: boolean
  onOpenSidebar: () => void
  onCloseSidebar: () => void
}

export function useMobileDrawerSwipe({
  containerRef,
  enabled,
  sidebarOpen,
  onOpenSidebar,
  onCloseSidebar,
}: UseMobileDrawerSwipeOptions): void {
  const latestRef = useRef({ sidebarOpen, onOpenSidebar, onCloseSidebar })
  latestRef.current = { sidebarOpen, onOpenSidebar, onCloseSidebar }

  useEffect(() => {
    const el = containerRef.current
    if (!enabled || !el) return
    let session: HorizontalSwipeSession | null = null
    const doc = el.ownerDocument
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const nowOf = (e: TouchEvent) => (e.timeStamp > 0 ? e.timeStamp : Date.now())

    const onStart = (e: TouchEvent) => {
      session = null
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (!touch) return
      if (hasBlockingOverlay(doc) || hasActiveTextSelection(win) || isSwipeExcludedTarget(e.target, el)) return
      const cur = latestRef.current
      session = beginDrawerSwipe({
        x: touch.clientX,
        y: touch.clientY,
        timeMs: nowOf(e),
        viewportWidth: win?.innerWidth ?? el.clientWidth,
        activeSurface: cur.sidebarOpen ? 'sidebar' : 'none',
      })
    }
    const onMove = (e: TouchEvent) => {
      if (!session) return
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (!touch) { session = null; return }
      session = moveHorizontalSwipe(session, { x: touch.clientX, y: touch.clientY, timeMs: nowOf(e) })
      if (session.phase === 'canceled') session = null
    }
    const onEnd = (e: TouchEvent) => {
      const active = session
      session = null
      if (!active || hasBlockingOverlay(el.ownerDocument)) return
      const touch = e.changedTouches[0]
      const action = drawerSwipeAction(active, { x: touch?.clientX ?? active.lastX, y: touch?.clientY ?? active.lastY, timeMs: nowOf(e), hasNonCollapsedSelection: hasActiveTextSelection(win) })
      if (action === 'open-sidebar') latestRef.current.onOpenSidebar()
      else if (action === 'close-sidebar') latestRef.current.onCloseSidebar()
    }
    const onCancel = () => { session = null }

    const listeners = { touchstart: onStart, touchmove: onMove, touchend: onEnd, touchcancel: onCancel }
    const events = Object.keys(listeners) as (keyof typeof listeners)[]
    for (const type of events) el.addEventListener(type, listeners[type], { passive: true })
    return () => {
      for (const type of events) el.removeEventListener(type, listeners[type])
    }
  }, [containerRef, enabled])
}
