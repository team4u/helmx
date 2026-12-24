import { useRef, useState, type PointerEvent } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import {
  clampWindowRect, centeredWindowRect, readWindowBounds, resizeWindowRect,
  WINDOW_SHELF_HEIGHT, type WindowRect, type WindowResizeEdge,
} from './modal-window-geometry.js'
import type { ModalWindowEntry, ModalWindowRegistry } from './modal-window-model.js'
import { INTERACTIVE_DESCENDANT_SELECTOR } from './primitive-helpers.js'
import { useWindowControlsBottom } from './window-viewport.js'

const DEFAULT_SIZE = { width: 600, height: 520 }
const DRAG_THRESHOLD = 5
const SHELF_DROP_HEIGHT = WINDOW_SHELF_HEIGHT + 10

interface WindowGesture {
  pointerId: number
  x: number
  y: number
  rect: WindowRect
  edge?: WindowResizeEdge
  moved: boolean
}

export function useModalWindowGeometry({ enabled, registry, entry, closeDisabled, hasShelf, onMinimize }: {
  enabled: boolean
  registry: ModalWindowRegistry | null
  entry: ModalWindowEntry | undefined
  closeDisabled: boolean
  hasShelf: boolean
  onMinimize: () => void
}) {
  const top = useWindowControlsBottom()
  const [bounds, setBounds] = useState<WindowRect | null>(null)
  const [dragRect, setDragRect] = useState<WindowRect | null>(null)
  const [dropping, setDropping] = useState(false)
  const gesture = useRef<WindowGesture | null>(null)
  const maximized = enabled && entry?.floatingMaximized === true

  useIsomorphicLayoutEffect(() => {
    if (!enabled) return
    const sync = () => {
      const next = readWindowBounds(top, hasShelf)
      setBounds((prev) => prev?.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height ? prev : next)
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [enabled, top, hasShelf])

  useIsomorphicLayoutEffect(() => {
    gesture.current = null
    setDragRect(null)
    setDropping(false)
  }, [enabled, entry?.id])

  const rect = (() => {
    if (bounds === null || !enabled) return undefined
    if (dragRect !== null) return dragRect
    if (maximized) return bounds
    const size = entry?.floatingSize ?? DEFAULT_SIZE
    return entry?.floatingRect ? clampWindowRect(entry.floatingRect, bounds) : centeredWindowRect(size.width, size.height, bounds)
  })()

  useIsomorphicLayoutEffect(() => {
    if (enabled && registry !== null && entry && !entry.floatingRect && !maximized && rect) {
      registry.moveFloating(entry.id, rect)
    }
  }, [enabled, registry, entry, maximized, rect])

  const isShelfDrop = (y: number): boolean => !closeDisabled && y >= window.innerHeight - SHELF_DROP_HEIGHT

  const nextDragRect = (event: PointerEvent, current: WindowGesture): WindowRect => {
    const available = readWindowBounds(top, hasShelf)
    const base = clampWindowRect(current.rect, available)
    const dx = event.clientX - current.x
    const dy = event.clientY - current.y
    if (current.edge) return resizeWindowRect(base, current.edge, dx, dy, available)
    return clampWindowRect({ ...base, x: base.x + dx, y: base.y + dy }, available)
  }

  return {
    rect,
    maximized,
    dropping,
    dragging: dragRect !== null,
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (rect === undefined || event.button !== 0 || gesture.current || maximized || !enabled) return
      const target = event.target
      if (!(target instanceof Element) || !event.currentTarget.contains(target)) return
      const edge = target.getAttribute('data-window-resize') as WindowResizeEdge | null
      const fromHandle = target.closest('.helmx-modal-header')
      const interactive = target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
      if (!edge && (!fromHandle || interactive)) return
      event.preventDefault()
      gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, rect, edge: edge ?? undefined, moved: false }
      target.setPointerCapture?.(event.pointerId)
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const current = gesture.current
      if (!current || current.pointerId !== event.pointerId) return
      if (!current.moved && Math.hypot(event.clientX - current.x, event.clientY - current.y) < DRAG_THRESHOLD) return
      current.moved = true
      setDropping(!current.edge && isShelfDrop(event.clientY))
      setDragRect(nextDragRect(event, current))
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const current = gesture.current
      if (!current || current.pointerId !== event.pointerId) return
      gesture.current = null
      setDragRect(null)
      setDropping(false)
      if (!current.moved || registry === null || entry === undefined) return
      const next = nextDragRect(event, current)
      if (!current.edge && isShelfDrop(event.clientY)) onMinimize()
      else registry.moveFloating(entry.id, next)
    },
    onPointerCancel(event: PointerEvent<HTMLDivElement>) {
      if (gesture.current?.pointerId !== event.pointerId) return
      gesture.current = null
      setDragRect(null)
      setDropping(false)
    },
  }
}
