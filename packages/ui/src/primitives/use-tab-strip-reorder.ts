/** Pointer-based horizontal tab reordering hook & pure geometry helpers for `<TabStrip>` (`@helmx/ui`). */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { firstNonFixedIndex, type TabStripItem } from './tab-strip-model.js'

const DRAG_THRESHOLD_PX = 8
const VERTICAL_ABORT_PX = 24
const AUTO_SCROLL_EDGE_PX = 36
const AUTO_SCROLL_MAX_STEP_PX = 10

export interface TabReorderSnapshotItem { key: string; index: number; left: number; width: number }
export interface TabReorderGeometry { dx: number; targetPos: number; targetIndex: number; shift: number }
export interface ActiveTabReorderState { fromKey: string; fromIndex: number; targetIndex: number; dx: number; shift: number }

export interface UseTabStripReorderOptions {
  items: ReadonlyArray<TabStripItem>
  visible: boolean
  onActivate?: (key: string) => void
  onReorder?: (fromKey: string, toIndex: number) => void
  listRef: RefObject<HTMLDivElement | null>
  itemRefs: RefObject<Map<string, HTMLDivElement>>
}

export function computeTabReorderGeometry(
  movable: ReadonlyArray<TabReorderSnapshotItem>,
  dragPos: number,
  rawDx: number,
): TabReorderGeometry {
  const dragged = movable[dragPos]!
  const first = movable[0]!
  const last = movable[movable.length - 1]!
  const dx = Math.max(first.left - dragged.left, Math.min(last.left + last.width - (dragged.left + dragged.width), rawDx))
  const gap =
    dragPos + 1 < movable.length
      ? Math.max(0, movable[dragPos + 1]!.left - (dragged.left + dragged.width))
      : dragPos > 0
        ? Math.max(0, dragged.left - (movable[dragPos - 1]!.left + movable[dragPos - 1]!.width))
        : 0

  let targetPos = dragPos
  if (dx > 0) {
    const edge = dragged.left + dragged.width + dx
    for (let i = dragPos + 1; i < movable.length && edge > movable[i]!.left + movable[i]!.width / 2; i += 1) targetPos = i
  } else if (dx < 0) {
    const edge = dragged.left + dx
    for (let i = dragPos - 1; i >= 0 && edge < movable[i]!.left + movable[i]!.width / 2; i -= 1) targetPos = i
  }
  return { dx, targetPos, targetIndex: movable[targetPos]!.index, shift: dragged.width + gap }
}

export function computeTabReorderOffsetX(dragState: ActiveTabReorderState | null, index: number): number {
  if (dragState === null) return 0
  if (index === dragState.fromIndex) return dragState.dx
  if (dragState.targetIndex > dragState.fromIndex && index > dragState.fromIndex && index <= dragState.targetIndex) return -dragState.shift
  if (dragState.targetIndex < dragState.fromIndex && index >= dragState.targetIndex && index < dragState.fromIndex) return dragState.shift
  return 0
}

const edgeStep = (dist: number): number =>
  Math.max(1, Math.round(Math.min(1, Math.max(0, (AUTO_SCROLL_EDGE_PX - dist) / AUTO_SCROLL_EDGE_PX)) * AUTO_SCROLL_MAX_STEP_PX))

export function computeAutoScrollStep(
  clientX: number,
  listLeft: number,
  listRight: number,
  scrollLeft: number,
  maxScrollLeft: number,
): number {
  if (maxScrollLeft <= 1) return 0
  if (clientX - listLeft < AUTO_SCROLL_EDGE_PX && scrollLeft > 0) return -edgeStep(clientX - listLeft)
  if (listRight - clientX < AUTO_SCROLL_EDGE_PX && scrollLeft < maxScrollLeft) return edgeStep(listRight - clientX)
  return 0
}

function measureMovableSnapshot(
  items: ReadonlyArray<TabStripItem>,
  listEl: HTMLDivElement,
  itemRefs: Map<string, HTMLDivElement>,
): TabReorderSnapshotItem[] {
  const listRect = listEl.getBoundingClientRect()
  const scrollLeft = listEl.scrollLeft
  const out: TabReorderSnapshotItem[] = []
  for (let i = firstNonFixedIndex(items); i < items.length; i += 1) {
    const item = items[i]!
    const el = item.fixed ? undefined : itemRefs.get(item.key)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    out.push({ key: item.key, index: i, left: rect.left - listRect.left + scrollLeft, width: rect.width })
  }
  return out
}

export function useTabStripReorder(options: UseTabStripReorderOptions) {
  const { items, visible, onReorder, listRef, itemRefs } = options
  const [drag, setDrag] = useState<ActiveTabReorderState | null>(null)
  const latest = useRef(options)
  latest.current = options
  const session = useRef<{ cancel: () => void; lostCapture: (id: number) => void } | null>(null)
  const suppress = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearSuppression = useCallback(() => {
    if (suppress.current !== null) clearTimeout(suppress.current)
    suppress.current = null
  }, [])

  const order = useMemo(() => items.map(t => `${t.fixed ? '1' : '0'}:${t.key}`).join('\u001e'), [items])
  useEffect(() => { session.current?.cancel() }, [order, visible, onReorder === undefined])
  useEffect(() => () => {
    session.current?.cancel()
    clearSuppression()
  }, [clearSuppression])

  const handleItemPointerDown = useCallback((item: TabStripItem, event: ReactPointerEvent<HTMLDivElement>) => {
    const list = listRef.current
    if (!visible || !latest.current.onReorder || !list || item.fixed || event.button !== 0 || event.pointerType === 'touch' ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || typeof window === 'undefined' ||
        (event.target instanceof Element && event.target.closest('.helmx-tab-strip-close')) ||
        latest.current.items.filter(t => !t.fixed).length < 2) return

    session.current?.cancel()
    const { key } = item
    const { pointerId, clientX: startX, clientY: startY, currentTarget: el } = event
    const controller = new AbortController()
    const { signal } = controller
    let movable: TabReorderSnapshotItem[] = []
    let dragPos = -1
    let crossed = false
    let startScroll = list.scrollLeft
    let lastX = startX
    let frame: number | undefined
    let targetIndex = -1

    const cancel = () => {
      controller.abort()
      session.current = null
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      if (dragPos < 0) return
      try {
        if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
      } catch { /* synthetic pointer or detached element */ }
      setDrag(null)
    }
    session.current = { cancel, lostCapture: id => { if (dragPos >= 0 && id === pointerId) cancel() } }

    const update = () => {
      const { dx, shift, targetIndex: next } = computeTabReorderGeometry(movable, dragPos, lastX - startX + (list.scrollLeft - startScroll))
      const fromIndex = movable[dragPos]!.index
      targetIndex = next
      if (next !== fromIndex) crossed = true
      setDrag({ fromKey: key, fromIndex, targetIndex, dx, shift })
    }
    const scrollStep = () => {
      const { left, right } = list.getBoundingClientRect()
      return computeAutoScrollStep(lastX, left, right, list.scrollLeft, list.scrollWidth - list.clientWidth)
    }
    const tick = () => {
      frame = undefined
      if (signal.aborted) return
      const step = scrollStep()
      if (!step) return
      const prev = list.scrollLeft
      list.scrollLeft = Math.max(0, Math.min(list.scrollWidth - list.clientWidth, prev + step))
      if (list.scrollLeft === prev) return
      update()
      frame = requestAnimationFrame(tick)
    }

    window.addEventListener('pointermove', e => {
      if (e.pointerId !== pointerId) return
      if (dragPos < 0) {
        if (Math.abs(e.clientX - startX) < DRAG_THRESHOLD_PX) {
          if (Math.abs(e.clientY - startY) > VERTICAL_ABORT_PX) cancel()
          return
        }
        movable = measureMovableSnapshot(latest.current.items, list, itemRefs.current)
        if (movable.length < 2) return cancel()
        dragPos = movable.findIndex(entry => entry.key === key)
        if (dragPos < 0) return cancel()
        startScroll = list.scrollLeft
        try { el.setPointerCapture?.(pointerId) } catch { /* synthetic pointer */ }
      }
      e.preventDefault()
      lastX = e.clientX
      update()
      if (scrollStep()) {
        if (frame === undefined && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(tick)
      } else if (frame !== undefined) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        frame = undefined
      }
    }, { signal })
    window.addEventListener('pointerup', e => {
      if (e.pointerId !== pointerId) return
      cancel()
      if (dragPos < 0) return
      clearSuppression()
      suppress.current = setTimeout(clearSuppression, 0)
      if (targetIndex !== movable[dragPos]!.index) latest.current.onReorder?.(key, targetIndex)
      else if (!crossed && Math.abs(e.clientY - startY) <= VERTICAL_ABORT_PX) latest.current.onActivate?.(key)
    }, { signal })
    window.addEventListener('pointercancel', e => { if (e.pointerId === pointerId) cancel() }, { signal })
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return
      if (dragPos >= 0) { e.preventDefault(); e.stopPropagation() }
      cancel()
    }, { signal, capture: true })
    window.addEventListener('blur', cancel, { signal })
  }, [clearSuppression, itemRefs, listRef, visible])

  const handleListClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (suppress.current === null) return
    clearSuppression()
    event.preventDefault()
    event.stopPropagation()
  }, [clearSuppression])

  return {
    isReordering: drag !== null,
    draggingKey: drag?.fromKey ?? null,
    getItemOffsetX: useCallback((index: number) => computeTabReorderOffsetX(drag, index), [drag]),
    handleItemPointerDown,
    handleItemLostPointerCapture: useCallback((event: ReactPointerEvent<HTMLDivElement>) => session.current?.lostCapture(event.pointerId), []),
    handleListClickCapture,
  }
}
