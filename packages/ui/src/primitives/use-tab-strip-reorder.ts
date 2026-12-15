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

export interface UseTabStripReorderResult {
  isReordering: boolean
  draggingKey: string | null
  getItemOffsetX: (index: number) => number
  handleItemPointerDown: (item: TabStripItem, event: ReactPointerEvent<HTMLDivElement>) => void
  handleItemLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void
  handleListClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => void
}

interface DragSession {
  key: string
  pointerId: number
  startX: number
  startY: number
  lastX: number
  startScrollLeft: number
  itemEl: HTMLDivElement
  listEl: HTMLDivElement
  active: boolean
  crossed: boolean
  movable: TabReorderSnapshotItem[]
  dragPos: number
  fromIndex: number
  targetIndex: number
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

export function useTabStripReorder({
  items,
  visible,
  onActivate,
  onReorder,
  listRef,
  itemRefs,
}: UseTabStripReorderOptions): UseTabStripReorderResult {
  const [dragState, setDragState] = useState<ActiveTabReorderState | null>(null)
  const latestRef = useRef({ items, onActivate, onReorder })
  latestRef.current = { items, onActivate, onReorder }

  const rtRef = useRef({
    session: null as DragSession | null,
    raf: null as number | null,
    suppressClick: false,
    suppressTimer: null as ReturnType<typeof setTimeout> | null,
    cleanup: null as (() => void) | null,
  })

  const orderSignature = useMemo(() => items.map((t) => `${t.fixed ? '1' : '0'}:${t.key}`).join('\u001e'), [items])

  const stopAutoScroll = (): void => {
    if (rtRef.current.raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rtRef.current.raf)
    rtRef.current.raf = null
  }

  const abortSession = useCallback(() => {
    stopAutoScroll()
    rtRef.current.cleanup?.()
    rtRef.current.cleanup = null
    const session = rtRef.current.session
    rtRef.current.session = null
    if (session?.active) {
      try {
        if (session.itemEl.hasPointerCapture?.(session.pointerId)) session.itemEl.releasePointerCapture(session.pointerId)
      } catch {
        // Ignore synthetic pointer events in tests or detached DOM nodes.
      }
      setDragState(null)
    }
  }, [])

  useEffect(() => { if (rtRef.current.session !== null) abortSession() }, [orderSignature, visible, onReorder === undefined, abortSession])

  useEffect(
    () => () => {
      abortSession()
      if (rtRef.current.suppressTimer !== null) clearTimeout(rtRef.current.suppressTimer)
      rtRef.current.suppressTimer = null
      rtRef.current.suppressClick = false
    },
    [abortSession],
  )

  const handleItemPointerDown = useCallback(
    (item: TabStripItem, event: ReactPointerEvent<HTMLDivElement>) => {
      const { items: curItems, onReorder: reorderFn } = latestRef.current
      if (
        !visible || !reorderFn || item.fixed || event.button !== 0 || event.pointerType === 'touch' ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.target instanceof Element && event.target.closest('.helmx-tab-strip-close') !== null)
      ) return
      const listEl = listRef.current
      if (listEl === null || curItems.filter((t) => !t.fixed).length < 2) return

      abortSession()
      rtRef.current.session = {
        key: item.key, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX,
        startScrollLeft: listEl.scrollLeft, itemEl: event.currentTarget, listEl, active: false, crossed: false,
        movable: [], dragPos: -1, fromIndex: -1, targetIndex: -1,
      }

      const listStep = (el: HTMLDivElement, x: number): [number, number] => {
        const max = el.scrollWidth - el.clientWidth
        const r = el.getBoundingClientRect()
        return [computeAutoScrollStep(x, r.left, r.right, el.scrollLeft, max), max]
      }

      const updateDrag = (s: DragSession, clientX: number): void => {
        s.lastX = clientX
        const g = computeTabReorderGeometry(s.movable, s.dragPos, clientX - s.startX + (s.listEl.scrollLeft - s.startScrollLeft))
        s.targetIndex = g.targetIndex
        if (g.targetIndex !== s.fromIndex) s.crossed = true
        setDragState({ fromKey: s.key, fromIndex: s.fromIndex, targetIndex: g.targetIndex, dx: g.dx, shift: g.shift })
      }

      const scheduleAutoScroll = (): void => {
        if (rtRef.current.raf !== null || typeof requestAnimationFrame !== 'function') return
        const tick = (): void => {
          rtRef.current.raf = null
          const s = rtRef.current.session
          if (!s?.active) return
          const [step, max] = listStep(s.listEl, s.lastX)
          if (step === 0) return
          const prev = s.listEl.scrollLeft
          s.listEl.scrollLeft = Math.max(0, Math.min(max, prev + step))
          if (s.listEl.scrollLeft !== prev) {
            updateDrag(s, s.lastX)
            rtRef.current.raf = requestAnimationFrame(tick)
          }
        }
        rtRef.current.raf = requestAnimationFrame(tick)
      }

      const onMove = (e: PointerEvent): void => {
        const cur = rtRef.current.session
        if (cur === null || e.pointerId !== cur.pointerId) return
        if (!cur.active) {
          const dx = Math.abs(e.clientX - cur.startX)
          const dy = Math.abs(e.clientY - cur.startY)
          if (dy > VERTICAL_ABORT_PX && dx < DRAG_THRESHOLD_PX) return abortSession()
          if (dx < DRAG_THRESHOLD_PX) return
          const movable = measureMovableSnapshot(latestRef.current.items, cur.listEl, itemRefs.current)
          const dragPos = movable.findIndex((entry) => entry.key === cur.key)
          if (movable.length < 2 || dragPos === -1) return abortSession()
          Object.assign(cur, { movable, dragPos, fromIndex: movable[dragPos]!.index, targetIndex: movable[dragPos]!.index, startScrollLeft: cur.listEl.scrollLeft, active: true })
          try { cur.itemEl.setPointerCapture?.(cur.pointerId) } catch { /* happy-dom synthetic pointer */ }
        }
        e.preventDefault()
        updateDrag(cur, e.clientX)
        if (listStep(cur.listEl, e.clientX)[0] !== 0) scheduleAutoScroll()
        else stopAutoScroll()
      }

      const onUp = (e: PointerEvent): void => {
        const cur = rtRef.current.session
        if (cur === null || e.pointerId !== cur.pointerId) return
        const { active, crossed, key, fromIndex, targetIndex, startY } = cur
        abortSession()
        if (!active) return
        rtRef.current.suppressClick = true
        if (rtRef.current.suppressTimer !== null) clearTimeout(rtRef.current.suppressTimer)
        rtRef.current.suppressTimer = setTimeout(() => { rtRef.current.suppressClick = false; rtRef.current.suppressTimer = null }, 0)
        if (targetIndex !== fromIndex) latestRef.current.onReorder?.(key, targetIndex)
        else if (!crossed && Math.abs(e.clientY - startY) <= VERTICAL_ABORT_PX) latestRef.current.onActivate?.(key)
      }

      const onCancel = (e: PointerEvent): void => { if (rtRef.current.session?.pointerId === e.pointerId) abortSession() }
      const onKeyDown = (e: KeyboardEvent): void => {
        if (e.key !== 'Escape') return
        if (rtRef.current.session?.active) { e.preventDefault(); e.stopPropagation() }
        abortSession()
      }

      if (typeof window !== 'undefined') {
        const listeners: ReadonlyArray<[string, EventListener, boolean?]> = [
          ['pointermove', onMove as EventListener],
          ['pointerup', onUp as EventListener],
          ['pointercancel', onCancel as EventListener],
          ['keydown', onKeyDown as EventListener, true],
          ['blur', abortSession as EventListener],
        ]
        for (const [type, fn, cap] of listeners) window.addEventListener(type, fn, cap)
        rtRef.current.cleanup = () => { for (const [type, fn, cap] of listeners) window.removeEventListener(type, fn, cap) }
      }
    },
    [abortSession, itemRefs, listRef, visible],
  )

  const handleItemLostPointerCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (rtRef.current.session?.active && rtRef.current.session.pointerId === event.pointerId) abortSession()
    },
    [abortSession],
  )

  const handleListClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!rtRef.current.suppressClick) return
    rtRef.current.suppressClick = false
    if (rtRef.current.suppressTimer !== null) { clearTimeout(rtRef.current.suppressTimer); rtRef.current.suppressTimer = null }
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const getItemOffsetX = useCallback((index: number): number => computeTabReorderOffsetX(dragState, index), [dragState])

  return {
    isReordering: dragState !== null,
    draggingKey: dragState?.fromKey ?? null,
    getItemOffsetX,
    handleItemPointerDown,
    handleItemLostPointerCapture,
    handleListClickCapture,
  }
}
