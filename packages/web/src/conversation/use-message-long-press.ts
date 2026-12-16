/**
 * Touch long-press on message chrome, kept as a supplement to the visible `...` menu.
 *
 * It never calls `preventDefault()` on pointer events and only arms on `[data-msg-menu-surface]` regions, so a
 * long-press on prose keeps the native text selection untouched. When it fires it dispatches a `contextmenu`
 * event at the touch point, which flows through the same `useContextMenuTrigger` handler as desktop right-click
 * (including its "selection inside → pass through" guard).
 */
import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { isMessageMenuSurfaceTarget } from './timeline-message-meta.js'

export const MESSAGE_LONG_PRESS_MS = 500
const MOVE_SLOP_PX = 10

export interface MessageLongPressPoint {
  x: number
  y: number
  /** Element the finger landed on; the context-menu path needs it as its real target. */
  target: Element
}

export interface MessageLongPressOptions {
  enabled: boolean
  onLongPress: (point: MessageLongPressPoint) => void
}

export interface MessageLongPressHandlers {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
}

export function useMessageLongPress({ enabled, onLongPress }: MessageLongPressOptions): MessageLongPressHandlers {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startRef = useRef<{ pointerId: number; x: number; y: number; target: Element } | null>(null)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const onLongPressRef = useRef(onLongPress)
  onLongPressRef.current = onLongPress

  const cancel = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null }
    startRef.current = null
  }, [])

  useEffect(() => () => { if (timerRef.current !== null) clearTimeout(timerRef.current) }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!enabledRef.current || event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0) return
    if (!isMessageMenuSurfaceTarget(event.target, event.currentTarget)) return
    cancel()
    startRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, target: event.target as Element }
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      const start = startRef.current
      startRef.current = null
      if (start === null) return
      onLongPressRef.current({ x: start.x, y: start.y, target: start.target })
    }, MESSAGE_LONG_PRESS_MS)
  }, [cancel])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const start = startRef.current
    if (start === null || event.pointerId !== start.pointerId) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_SLOP_PX) cancel()
  }, [cancel])

  return { onPointerDown, onPointerMove, onPointerUp: cancel, onPointerCancel: cancel }
}
