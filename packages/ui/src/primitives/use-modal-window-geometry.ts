import { useRef, useState, type PointerEvent } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import {
  clampWindowRect, centeredWindowRect, cornerWindowRect, nearestWindowCorner, readWindowBounds, resizeWindowRect,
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

export function useModalWindowGeometry({ mode, registry, entry, anchor, closeDisabled, hasShelf, onMinimize }: {
  mode: 'floating' | 'mini' | 'peek' | null
  registry: ModalWindowRegistry | null
  entry: ModalWindowEntry | undefined
  anchor: HTMLElement | undefined
  closeDisabled: boolean
  hasShelf: boolean
  onMinimize: () => void
}) {
  const top = useWindowControlsBottom()
  const [bounds, setBounds] = useState<WindowRect | null>(null)
  const [dragRect, setDragRect] = useState<WindowRect | null>(null)
  const [dropping, setDropping] = useState(false)
  const gesture = useRef<WindowGesture | null>(null)
  const suppressClick = useRef(false)
  const maximized = mode === 'floating' && entry?.floatingMaximized === true

  useIsomorphicLayoutEffect(() => {
    if (mode === null) return
    const sync = () => {
      const next = readWindowBounds(top, hasShelf)
      setBounds((prev) => prev?.x === next.x && prev.y === next.y && prev.width === next.width && prev.height === next.height ? prev : next)
    }
    sync()
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [mode, top, hasShelf])

  useIsomorphicLayoutEffect(() => {
    gesture.current = null
    suppressClick.current = false
    setDragRect(null)
    setDropping(false)
  }, [mode, entry?.id])

  const rect = (() => {
    if (bounds === null || mode === null) return undefined
    if (dragRect !== null) return dragRect
    if (maximized) return bounds
    if (mode === 'mini') return cornerWindowRect(entry?.miniCorner ?? 'bottom-right', bounds)
    if (mode === 'peek' && anchor) {
      const position = anchor.getBoundingClientRect()
      const height = Math.min(entry?.hasMiniContent ? 216 : 460, Math.max(0, position.top - bounds.y - 4))
      const width = Math.min(entry?.hasMiniContent ? 420 : 620, bounds.width)
      const x = Math.min(Math.max(position.left, bounds.x), bounds.x + bounds.width - width)
      return { x, y: Math.max(bounds.y, position.top - height - 4), width, height }
    }
    const size = entry?.floatingSize ?? DEFAULT_SIZE
    return entry?.floatingRect ? clampWindowRect(entry.floatingRect, bounds) : centeredWindowRect(size.width, size.height, bounds)
  })()

  useIsomorphicLayoutEffect(() => {
    if (mode === 'floating' && registry !== null && entry && !entry.floatingRect && !maximized && rect) {
      registry.moveFloating(entry.id, rect)
    }
  }, [mode, registry, entry, maximized, rect])

  const isShelfDrop = (y: number): boolean => (mode === 'floating' || mode === 'mini') && !closeDisabled && y >= window.innerHeight - SHELF_DROP_HEIGHT

  const nextDragRect = (event: PointerEvent, current: WindowGesture): WindowRect => {
    const available = readWindowBounds(top, hasShelf)
    const base = mode === 'mini' ? current.rect : clampWindowRect(current.rect, available)
    const dx = event.clientX - current.x
    const dy = event.clientY - current.y
    if (current.edge) return resizeWindowRect(base, current.edge, dx, dy, available)
    if (mode === 'mini') return {
      ...base,
      x: Math.min(Math.max(base.x + dx, available.x), available.x + available.width - base.width),
      y: Math.min(Math.max(base.y + dy, available.y), available.y + available.height - base.height),
    }
    return clampWindowRect({ ...base, x: base.x + dx, y: base.y + dy }, available)
  }

  return {
    rect,
    maximized,
    dropping,
    dragging: dragRect !== null,
    consumeDragClick: () => {
      const consumed = suppressClick.current
      suppressClick.current = false
      return consumed
    },
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (rect === undefined || event.button !== 0 || gesture.current || maximized || (mode !== 'floating' && mode !== 'mini')) return
      const target = event.target
      if (!(target instanceof Element) || !event.currentTarget.contains(target)) return
      const edge = target.getAttribute('data-window-resize') as WindowResizeEdge | null
      const fromHandle = target.closest(mode === 'mini' ? '[data-mini-drag]' : '.helmx-modal-header')
      const interactive = target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
      if (!edge && (!fromHandle || (interactive && !interactive.matches('[data-mini-drag]')))) return
      event.preventDefault()
      suppressClick.current = false
      gesture.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, rect, edge: edge ?? undefined, moved: false }
      // Capture on the hit target so a tap on the compact body still activates its button.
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
      suppressClick.current = true
      const next = nextDragRect(event, current)
      if (!current.edge && isShelfDrop(event.clientY)) onMinimize()
      else if (mode === 'floating') registry.moveFloating(entry.id, next)
      else if (mode === 'mini') registry.setMiniCorner(entry.id, nearestWindowCorner(next, readWindowBounds(top, hasShelf)))
    },
    onPointerCancel(event: PointerEvent<HTMLDivElement>) {
      if (gesture.current?.pointerId !== event.pointerId) return
      gesture.current = null
      setDragRect(null)
      setDropping(false)
    },
  }
}
