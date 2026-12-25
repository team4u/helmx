/**
 * Touch long-press on message chrome, kept as a supplement to the visible `...` menu.
 *
 * Only `[data-msg-menu-surface]` regions arm the timer and pointer events are never `preventDefault()`ed, so a
 * long-press on prose keeps the native text selection. When the timer fires it dispatches a `contextmenu` at the
 * touch point, which flows through the same `useContextMenuTrigger` handler as desktop right-click (same guards,
 * focus return and point anchoring).
 *
 * Android then fires its own `contextmenu` for that very long-press. That duplicate is recognised by the claimed
 * touch point and consumed, so the platform menu never opens on top of ours. Everything else — Shift+right-click,
 * a press on prose, on an existing selection or in an editable control — never matches the claim's shared-guard
 * check and keeps its native behaviour, exactly as before the long-press existed.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { shouldBypassContextMenu, useContextMenuTrigger } from '@helmx/ui'
import { ignoreNonMessageMenuSurfaceTarget, isMessageMenuSurfaceTarget } from './timeline-message-meta.js'

export const MESSAGE_LONG_PRESS_MS = 500
/** The platform's own `contextmenu` follows ours within a few frames; anything later is a new gesture. */
export const CLAIMED_TOUCH_WINDOW_MS = 350
const CLAIMED_TOUCH_SLOP_PX = 12
const MOVE_SLOP_PX = 10

interface ClaimedTouch {
  x: number
  y: number
  at: number
}

export interface TouchContextMenuOptions {
  /** Armed only while the message exposes its `...` menu (history, not generating, not queued). */
  enabled: boolean
  /** The point menu of this message is open: the platform's own event already won the race for this gesture. */
  isMenuOpen: boolean
  /** Surface handler from `useContextMenuTrigger` (shared guards, focus return, point anchoring). */
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}

export interface TouchContextMenuBinding {
  pointerProps: {
    onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
    onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  }
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}

export function useTouchContextMenu({ enabled, isMenuOpen, onContextMenu }: TouchContextMenuOptions): TouchContextMenuBinding {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startRef = useRef<{ pointerId: number; x: number; y: number; target: Element } | null>(null)
  const claimRef = useRef<ClaimedTouch | null>(null)
  const dispatchedRef = useRef<WeakSet<Event> | null>(null)
  const latest = useRef({ enabled, isMenuOpen, onContextMenu })
  latest.current = { enabled, isMenuOpen, onContextMenu }

  const cancel = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null }
    startRef.current = null
  }, [])

  useEffect(() => () => { if (timerRef.current !== null) clearTimeout(timerRef.current) }, [])

  // A claim belongs to one gesture: once its menu has been closed, a later press at the same spot is a new gesture.
  const wasOpenRef = useRef(false)
  useEffect(() => {
    if (wasOpenRef.current && !isMenuOpen) claimRef.current = null
    wasOpenRef.current = isMenuOpen
  }, [isMenuOpen])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!latest.current.enabled || event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0) return
    if (!isMessageMenuSurfaceTarget(event.target, event.currentTarget)) return
    cancel()
    startRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, target: event.target as Element }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const start = startRef.current
      startRef.current = null
      if (start === null) return
      dispatchedRef.current ??= new WeakSet()
      const native = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: Math.round(start.x), clientY: Math.round(start.y), button: 0 })
      dispatchedRef.current.add(native)
      start.target.dispatchEvent(native)
    }, MESSAGE_LONG_PRESS_MS)
  }, [cancel])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const start = startRef.current
    if (start === null || event.pointerId !== start.pointerId) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_SLOP_PX) cancel()
  }, [cancel])

  const handleContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (dispatchedRef.current?.has(event.nativeEvent) === true) {
      // Our own event. If the platform's contextmenu already opened the menu for this gesture, ours is the duplicate.
      if (latest.current.isMenuOpen) { event.preventDefault(); event.stopPropagation(); return }
      latest.current.onContextMenu(event)
      // Claim the gesture only when the shared handler accepted the point; a bypassed press (selection, prose…) claims nothing.
      if (event.defaultPrevented) claimRef.current = { x: event.clientX, y: event.clientY, at: performance.now() }
      return
    }
    const claim = claimRef.current
    const isPlatformDuplicate =
      claim !== null &&
      performance.now() - claim.at < CLAIMED_TOUCH_WINDOW_MS &&
      Math.hypot(event.clientX - claim.x, event.clientY - claim.y) <= CLAIMED_TOUCH_SLOP_PX &&
      !shouldBypassContextMenu(event, { shouldIgnoreTarget: ignoreNonMessageMenuSurfaceTarget })
    if (isPlatformDuplicate) {
      // Same touch gesture: the platform menu must not open over ours. Shift+click, prose, selections and editable
      // targets never get here (shared guards) and keep their native behaviour.
      event.preventDefault()
      event.stopPropagation()
      return
    }
    latest.current.onContextMenu(event)
  }, [])

  return { pointerProps: { onPointerDown, onPointerMove, onPointerUp: cancel, onPointerCancel: cancel }, onContextMenu: handleContextMenu }
}

/** Human and assistant history share the same menu surface and single-flight fork action. */
export function useMessageMenu(enabled: boolean, entryId: number | undefined, onFork: (id: number) => Promise<void>) {
  const menu = useContextMenuTrigger({ disabled: !enabled, returnFocusSelector: '.msg-more-trigger', shouldIgnoreTarget: ignoreNonMessageMenuSurfaceTarget })
  const touch = useTouchContextMenu({ enabled, isMenuOpen: menu.open, onContextMenu: menu.triggerProps.onContextMenu })
  const [forking, setForking] = useState(false)
  const inFlight = useRef(false)
  const fork = async () => {
    if (entryId === undefined || inFlight.current) return
    inFlight.current = true
    setForking(true)
    try { await onFork(entryId) } finally { inFlight.current = false; setForking(false) }
  }
  return {
    triggerProps: { ...menu.triggerProps, onContextMenu: touch.onContextMenu, ...touch.pointerProps },
    menuProps: menu.menuProps,
    forking, fork,
  }
}
