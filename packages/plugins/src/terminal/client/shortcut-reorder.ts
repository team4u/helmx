/**
 * Shared drag-and-drop, touch pointer, and keyboard reorder hook for
 * `MacroListView` (1D vertical handle) and `MobileKeybarEditor` (2D grid caps).
 * Pure TypeScript module (zero React components; Fast Refresh safe).
 */
import {
  useRef, useState,
  type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject,
} from 'react'

export function moveArrayItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return [...list]
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}

export function scheduleFocus(fn: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const frame = requestAnimationFrame(fn)
    return () => cancelAnimationFrame(frame)
  }
  const timer = setTimeout(fn, 0)
  return () => clearTimeout(timer)
}

const setCap = (el: HTMLElement, id: number): void => { try { el.setPointerCapture(id) } catch { /* ignore */ } }
const relCap = (el: HTMLElement, id: number): void => {
  try { if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id) } catch { /* ignore */ }
}

export interface UseReorderableListOptions {
  axis: 'vertical' | 'grid'; itemAttr: string; count: number; enabled?: boolean
  pointerMode: 'handle' | 'touch-threshold'; onReorder: (from: number, to: number) => void
}
export interface ReorderableListController {
  containerRef: RefObject<HTMLDivElement | null>
  dragOverIdx: number | null
  getDragProps: <E extends HTMLElement = HTMLElement>(index: number) => {
    draggable: boolean; onDragStart: (e: DragEvent<E>) => void; onDragOver: (e: DragEvent<E>) => void
    onDrop: (e: DragEvent<E>) => void; onDragEnd: () => void
  }
  getPointerProps: <E extends HTMLElement = HTMLButtonElement>(index: number) => {
    onPointerDown: (e: ReactPointerEvent<E>) => void; onPointerMove: (e: ReactPointerEvent<E>) => void
    onPointerUp: (e: ReactPointerEvent<E>) => void; onPointerCancel: (e: ReactPointerEvent<E>) => void
  }
  moveAndFocus: (from: number, delta: -1 | 1, resolveFocus: (root: HTMLElement) => HTMLElement | null) => boolean
  handleReorderKeyDown: (index: number, e: ReactKeyboardEvent<HTMLElement>, resolveFocus: (root: HTMLElement) => HTMLElement | null) => void
}

export function useReorderableList({
  axis, itemAttr, count, enabled = true, pointerMode, onReorder,
}: UseReorderableListOptions): ReorderableListController {
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const ptrRef = useRef<{ from: number; over: number; x: number; y: number; moved: boolean } | null>(null)
  const clearDrag = (): void => { setDragIdx(null); setDragOverIdx(null) }

  const getDragProps: ReorderableListController['getDragProps'] = (index) => ({
    draggable: enabled,
    onDragStart: (e) => {
      if (!enabled) return
      setDragIdx(index)
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(index)) } catch { /* ignore */ }
    },
    onDragOver: (e) => { if (enabled) { e.preventDefault(); if (dragOverIdx !== index) setDragOverIdx(index) } },
    onDrop: (e) => {
      if (!enabled) return
      e.preventDefault()
      const from = dragIdx
      clearDrag()
      if (from !== null && from !== index) onReorder(from, index)
    },
    onDragEnd: clearDrag,
  })

  const onPointerMove = (e: ReactPointerEvent<HTMLElement>): void => {
    const ptr = ptrRef.current
    if (!ptr || !containerRef.current) return
    if (!ptr.moved) {
      if (Math.abs(e.clientX - ptr.x) < 8 && Math.abs(e.clientY - ptr.y) < 8) return
      ptr.moved = true; setDragIdx(ptr.from); setDragOverIdx(ptr.from); setCap(e.currentTarget, e.pointerId)
    }
    let target = axis === 'vertical' ? ptr.from : ptr.over
    for (const el of containerRef.current.querySelectorAll<HTMLElement>(`[${itemAttr}]`)) {
      const r = el.getBoundingClientRect()
      if (e.clientY >= r.top && e.clientY <= r.bottom && (axis === 'vertical' || (e.clientX >= r.left && e.clientX <= r.right))) {
        const parsed = Number(el.getAttribute(itemAttr))
        if (Number.isInteger(parsed)) { target = parsed; break }
      }
    }
    if (ptr.over !== target) { ptr.over = target; setDragOverIdx(target) }
  }

  const onPointerEnd = (e: ReactPointerEvent<HTMLElement>): void => {
    const ptr = ptrRef.current
    ptrRef.current = null; relCap(e.currentTarget, e.pointerId); clearDrag()
    if (ptr && ptr.moved && ptr.from !== ptr.over) onReorder(ptr.from, ptr.over)
  }

  const getPointerProps: ReorderableListController['getPointerProps'] = (index) => ({
    onPointerDown: (e) => {
      if (!enabled) return
      if (pointerMode === 'handle') {
        if (e.pointerType === 'mouse' && e.button !== 0) return
        e.preventDefault()
        ptrRef.current = { from: index, over: index, x: e.clientX, y: e.clientY, moved: true }
        setDragIdx(index); setDragOverIdx(index); setCap(e.currentTarget, e.pointerId)
      } else if (e.pointerType !== 'mouse') {
        ptrRef.current = { from: index, over: index, x: e.clientX, y: e.clientY, moved: false }
      }
    },
    onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd,
  })

  const moveAndFocus: ReorderableListController['moveAndFocus'] = (from, delta, resolveFocus) => {
    const to = from + delta
    if (!enabled || to < 0 || to >= count) return false
    onReorder(from, to)
    scheduleFocus(() => { const root = containerRef.current; if (root) resolveFocus(root)?.focus() })
    return true
  }

  const handleReorderKeyDown: ReorderableListController['handleReorderKeyDown'] = (index, e, resolveFocus) => {
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return
    const delta: -1 | 0 | 1 = axis === 'vertical'
      ? (e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0)
      : (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0)
    if (delta === 0) return
    if (axis === 'vertical' || (enabled && index + delta >= 0 && index + delta < count)) {
      e.preventDefault()
      moveAndFocus(index, delta, resolveFocus)
    }
  }

  return { containerRef, dragOverIdx, getDragProps, getPointerProps, moveAndFocus, handleReorderKeyDown }
}
