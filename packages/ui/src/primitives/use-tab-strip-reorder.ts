/**
 * Pointer-based horizontal tab reordering hook & pure geometry helpers for `<TabStrip>` (`@helmx/ui`).
 *
 * Design invariants:
 * - Zero external DnD dependency and zero HTML5 `draggable` ghost clipping;
 * - Opt-in via `onReorder`; desktop mouse/pen only (`pointerType !== 'touch'`) so touch
 *   horizontal scrolling on `> 680px` tablets is never hijacked;
 * - 5px horizontal drag threshold preserves click activation, double-click pin, and middle-click close;
 * - Snapshot content-space coordinates on drag start + leading-edge vs. midpoint comparison give
 *   monotone, oscillation-free slot calculation for both equal-width (`workspace`) and variable-width
 *   (`panel`) tabs, with `ΔscrollLeft` compensation during edge auto-scrolling;
 * - Commits `onReorder(fromKey, toIndex)` once on `pointerup` and suppresses only the immediate
 *   trailing `click` via a self-expiring macrotask guard so background tab reordering never triggers
 *   unintended activation or leaks across future clicks;
 * - Watches only structural key/fixed changes (`orderSignature`) and `visible`, so high-frequency
 *   live `statusTone` / `label` / `dirty` updates never abort an in-progress drag.
 */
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
import type { TabStripItem } from './tab-strip-model.js'

const DRAG_THRESHOLD_PX = 8
const VERTICAL_ABORT_PX = 24
const AUTO_SCROLL_EDGE_PX = 36
const AUTO_SCROLL_MAX_STEP_PX = 10

export interface TabReorderSnapshotItem {
  key: string
  index: number
  /** Left edge in list content coordinates (`rect.left - listRect.left + list.scrollLeft`). */
  left: number
  width: number
}

export interface TabReorderGeometry {
  dx: number
  targetPos: number
  targetIndex: number
  shift: number
}

export interface ActiveTabReorderState {
  fromKey: string
  fromIndex: number
  targetIndex: number
  dx: number
  shift: number
}

/**
 * Pure, oscillation-free geometry computation for horizontal tab reordering.
 *
 * Uses the dragged tab's leading edge (`right` when moving right, `left` when moving left)
 * against the immutable initial midpoints of sibling movable tabs, so wide tabs dragged over
 * narrow tabs (and vice versa) always cross cleanly at half the sibling's width.
 */
export function computeTabReorderGeometry(
  movable: ReadonlyArray<TabReorderSnapshotItem>,
  dragPos: number,
  rawDx: number,
): TabReorderGeometry {
  const dragged = movable[dragPos]!
  const first = movable[0]!
  const last = movable[movable.length - 1]!
  const minDx = first.left - dragged.left
  const maxDx = last.left + last.width - (dragged.left + dragged.width)
  const dx = Math.max(minDx, Math.min(maxDx, rawDx))

  let gap = 0
  if (dragPos + 1 < movable.length) {
    gap = Math.max(0, movable[dragPos + 1]!.left - (dragged.left + dragged.width))
  } else if (dragPos > 0) {
    const prev = movable[dragPos - 1]!
    gap = Math.max(0, dragged.left - (prev.left + prev.width))
  }
  const shift = dragged.width + gap

  let targetPos = dragPos
  if (dx > 0) {
    const draggedRight = dragged.left + dragged.width + dx
    for (let i = dragPos + 1; i < movable.length; i += 1) {
      const sibling = movable[i]!
      if (draggedRight > sibling.left + sibling.width / 2) {
        targetPos = i
      } else {
        break
      }
    }
  } else if (dx < 0) {
    const draggedLeft = dragged.left + dx
    for (let i = dragPos - 1; i >= 0; i -= 1) {
      const sibling = movable[i]!
      if (draggedLeft < sibling.left + sibling.width / 2) {
        targetPos = i
      } else {
        break
      }
    }
  }

  return {
    dx,
    targetPos,
    targetIndex: movable[targetPos]!.index,
    shift,
  }
}

/** Compute the horizontal `translateX` offset in pixels for a tab at `index` during an active drag. */
export function computeTabReorderOffsetX(
  dragState: ActiveTabReorderState | null,
  index: number,
): number {
  if (dragState === null) return 0
  if (index === dragState.fromIndex) return dragState.dx
  if (
    dragState.targetIndex > dragState.fromIndex &&
    index > dragState.fromIndex &&
    index <= dragState.targetIndex
  ) {
    return -dragState.shift
  }
  if (
    dragState.targetIndex < dragState.fromIndex &&
    index >= dragState.targetIndex &&
    index < dragState.fromIndex
  ) {
    return dragState.shift
  }
  return 0
}

/** Compute horizontal auto-scroll delta per animation frame when the pointer nears list edges. */
export function computeAutoScrollStep(
  clientX: number,
  listLeft: number,
  listRight: number,
  scrollLeft: number,
  maxScrollLeft: number,
): number {
  if (maxScrollLeft <= 1) return 0
  const distLeft = clientX - listLeft
  if (distLeft < AUTO_SCROLL_EDGE_PX && scrollLeft > 0) {
    const ratio = Math.min(1, Math.max(0, (AUTO_SCROLL_EDGE_PX - distLeft) / AUTO_SCROLL_EDGE_PX))
    return -Math.max(1, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX))
  }
  const distRight = listRight - clientX
  if (distRight < AUTO_SCROLL_EDGE_PX && scrollLeft < maxScrollLeft) {
    const ratio = Math.min(1, Math.max(0, (AUTO_SCROLL_EDGE_PX - distRight) / AUTO_SCROLL_EDGE_PX))
    return Math.max(1, Math.round(ratio * AUTO_SCROLL_MAX_STEP_PX))
  }
  return 0
}

interface PendingDragSession {
  key: string
  pointerId: number
  startClientX: number
  startClientY: number
  lastClientX: number
  startScrollLeft: number
  itemEl: HTMLDivElement
  listEl: HTMLDivElement
  active: boolean
  hasCrossedSlot: boolean
  movable: TabReorderSnapshotItem[]
  dragPos: number
  fromIndex: number
  targetIndex: number
}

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

function measureMovableSnapshot(
  items: ReadonlyArray<TabStripItem>,
  listEl: HTMLDivElement,
  itemRefs: Map<string, HTMLDivElement>,
): TabReorderSnapshotItem[] {
  const listRect = listEl.getBoundingClientRect()
  const scrollLeft = listEl.scrollLeft
  let minIdx = 0
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.fixed === true) {
      minIdx = i + 1
    }
  }
  const snapshot: TabReorderSnapshotItem[] = []
  for (let i = minIdx; i < items.length; i += 1) {
    const item = items[i]!
    if (item.fixed === true) continue
    const el = itemRefs.get(item.key)
    if (!el) continue
    const rect = el.getBoundingClientRect()
    snapshot.push({
      key: item.key,
      index: i,
      left: rect.left - listRect.left + scrollLeft,
      width: rect.width,
    })
  }
  return snapshot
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

  const itemsRef = useRef(items)
  itemsRef.current = items
  const onActivateRef = useRef(onActivate)
  onActivateRef.current = onActivate
  const onReorderRef = useRef(onReorder)
  onReorderRef.current = onReorder

  const sessionRef = useRef<PendingDragSession | null>(null)
  const autoScrollRafRef = useRef<number | null>(null)
  const suppressClickRef = useRef(false)
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null)

  const orderSignature = useMemo(
    () => items.map((item) => `${item.fixed === true ? '1' : '0'}:${item.key}`).join('\u001e'),
    [items],
  )

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(autoScrollRafRef.current)
    }
    autoScrollRafRef.current = null
  }, [])

  const armSuppressClick = useCallback(() => {
    suppressClickRef.current = true
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current)
    }
    // Self-expire at the end of the current macrotask turn so a release outside
    // the tab button (which may not fire a synthetic `click`) never swallows a later click.
    suppressClickTimerRef.current = setTimeout(() => {
      suppressClickRef.current = false
      suppressClickTimerRef.current = null
    }, 0)
  }, [])

  const abortSession = useCallback(() => {
    stopAutoScroll()
    const cleanup = cleanupWindowListenersRef.current
    cleanupWindowListenersRef.current = null
    cleanup?.()

    const session = sessionRef.current
    sessionRef.current = null
    if (session !== null && session.active) {
      try {
        if (
          typeof session.itemEl.hasPointerCapture === 'function' &&
          session.itemEl.hasPointerCapture(session.pointerId)
        ) {
          session.itemEl.releasePointerCapture(session.pointerId)
        }
      } catch {
        // Ignore synthetic pointer events in tests or detached DOM nodes.
      }
      setDragState(null)
    }
  }, [stopAutoScroll])

  const updateDragFromPointer = useCallback((session: PendingDragSession, clientX: number) => {
    session.lastClientX = clientX
    const rawDx = clientX - session.startClientX + (session.listEl.scrollLeft - session.startScrollLeft)
    const geometry = computeTabReorderGeometry(session.movable, session.dragPos, rawDx)
    session.targetIndex = geometry.targetIndex
    if (geometry.targetIndex !== session.fromIndex) {
      session.hasCrossedSlot = true
    }
    setDragState({
      fromKey: session.key,
      fromIndex: session.fromIndex,
      targetIndex: geometry.targetIndex,
      dx: geometry.dx,
      shift: geometry.shift,
    })
  }, [])

  const scheduleAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null || typeof requestAnimationFrame !== 'function') {
      return
    }
    const tick = (): void => {
      autoScrollRafRef.current = null
      const session = sessionRef.current
      if (session === null || !session.active) return
      const listEl = session.listEl
      const maxScrollLeft = listEl.scrollWidth - listEl.clientWidth
      const listRect = listEl.getBoundingClientRect()
      const step = computeAutoScrollStep(
        session.lastClientX,
        listRect.left,
        listRect.right,
        listEl.scrollLeft,
        maxScrollLeft,
      )
      if (step === 0) return
      const prevScrollLeft = listEl.scrollLeft
      listEl.scrollLeft = Math.max(0, Math.min(maxScrollLeft, prevScrollLeft + step))
      if (listEl.scrollLeft !== prevScrollLeft) {
        updateDragFromPointer(session, session.lastClientX)
        autoScrollRafRef.current = requestAnimationFrame(tick)
      }
    }
    autoScrollRafRef.current = requestAnimationFrame(tick)
  }, [updateDragFromPointer])

  // Abort if the tab list structure changes (add/remove/rekey/fixed change), hides, or disables reorder.
  useEffect(() => {
    if (sessionRef.current !== null) {
      abortSession()
    }
  }, [orderSignature, visible, onReorder === undefined, abortSession])

  // Cleanup on unmount.
  useEffect(() => {
    return () => {
      abortSession()
      if (suppressClickTimerRef.current !== null) {
        clearTimeout(suppressClickTimerRef.current)
        suppressClickTimerRef.current = null
      }
      suppressClickRef.current = false
    }
  }, [abortSession])

  const handleItemPointerDown = useCallback(
    (item: TabStripItem, event: ReactPointerEvent<HTMLDivElement>) => {
      if (
        !visible ||
        onReorderRef.current === undefined ||
        item.fixed === true ||
        event.button !== 0 ||
        event.pointerType === 'touch' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return
      }
      if (
        event.target instanceof Element &&
        event.target.closest('.helmx-tab-strip-close') !== null
      ) {
        return
      }
      const listEl = listRef.current
      if (listEl === null) return

      const currentItems = itemsRef.current
      let movableCount = 0
      for (const tab of currentItems) {
        if (tab.fixed !== true) movableCount += 1
      }
      if (movableCount < 2) return

      abortSession()

      const itemEl = event.currentTarget
      const session: PendingDragSession = {
        key: item.key,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        lastClientX: event.clientX,
        startScrollLeft: listEl.scrollLeft,
        itemEl,
        listEl,
        active: false,
        hasCrossedSlot: false,
        movable: [],
        dragPos: -1,
        fromIndex: -1,
        targetIndex: -1,
      }
      sessionRef.current = session

      const handlePointerMove = (moveEvent: PointerEvent): void => {
        const cur = sessionRef.current
        if (cur === null || moveEvent.pointerId !== cur.pointerId) return
        if (!cur.active) {
          const deltaX = Math.abs(moveEvent.clientX - cur.startClientX)
          const deltaY = Math.abs(moveEvent.clientY - cur.startClientY)
          if (deltaY > VERTICAL_ABORT_PX && deltaX < DRAG_THRESHOLD_PX) {
            abortSession()
            return
          }
          if (deltaX < DRAG_THRESHOLD_PX) {
            return
          }
          const movable = measureMovableSnapshot(itemsRef.current, cur.listEl, itemRefs.current)
          const dragPos = movable.findIndex((entry) => entry.key === cur.key)
          if (movable.length < 2 || dragPos === -1) {
            abortSession()
            return
          }
          cur.movable = movable
          cur.dragPos = dragPos
          cur.fromIndex = movable[dragPos]!.index
          cur.targetIndex = cur.fromIndex
          cur.startScrollLeft = cur.listEl.scrollLeft
          cur.active = true
          try {
            cur.itemEl.setPointerCapture?.(cur.pointerId)
          } catch {
            // Synthetic PointerEvent in happy-dom has no active pointer id.
          }
        }
        moveEvent.preventDefault()
        updateDragFromPointer(cur, moveEvent.clientX)
        const maxScrollLeft = cur.listEl.scrollWidth - cur.listEl.clientWidth
        const listRect = cur.listEl.getBoundingClientRect()
        if (
          computeAutoScrollStep(
            moveEvent.clientX,
            listRect.left,
            listRect.right,
            cur.listEl.scrollLeft,
            maxScrollLeft,
          ) !== 0
        ) {
          scheduleAutoScroll()
        } else {
          stopAutoScroll()
        }
      }

      const handlePointerUp = (upEvent: PointerEvent): void => {
        const cur = sessionRef.current
        if (cur === null || upEvent.pointerId !== cur.pointerId) return
        const wasActive = cur.active
        const hasCrossedSlot = cur.hasCrossedSlot
        const fromKey = cur.key
        const fromIndex = cur.fromIndex
        const targetIndex = cur.targetIndex
        const startClientY = cur.startClientY
        abortSession()
        if (wasActive) {
          armSuppressClick()
          if (targetIndex !== fromIndex) {
            onReorderRef.current?.(fromKey, targetIndex)
          } else if (
            !hasCrossedSlot &&
            Math.abs(upEvent.clientY - startClientY) <= VERTICAL_ABORT_PX
          ) {
            // Slight horizontal drift while clicking a tab never crossed a neighbor midpoint:
            // activate explicitly because `setPointerCapture` on `itemEl` redirects the browser's
            // synthetic `click` away from the inner `<button role="tab">`.
            onActivateRef.current?.(fromKey)
          }
        }
      }

      const handlePointerCancel = (cancelEvent: PointerEvent): void => {
        const cur = sessionRef.current
        if (cur === null || cancelEvent.pointerId !== cur.pointerId) return
        abortSession()
      }

      const handleKeyDown = (keyEvent: KeyboardEvent): void => {
        if (keyEvent.key === 'Escape') {
          const cur = sessionRef.current
          if (cur !== null && cur.active) {
            keyEvent.preventDefault()
            keyEvent.stopPropagation()
          }
          abortSession()
        }
      }

      const handleWindowBlur = (): void => {
        abortSession()
      }

      if (typeof window !== 'undefined') {
        window.addEventListener('pointermove', handlePointerMove)
        window.addEventListener('pointerup', handlePointerUp)
        window.addEventListener('pointercancel', handlePointerCancel)
        window.addEventListener('keydown', handleKeyDown, true)
        window.addEventListener('blur', handleWindowBlur)
        cleanupWindowListenersRef.current = () => {
          window.removeEventListener('pointermove', handlePointerMove)
          window.removeEventListener('pointerup', handlePointerUp)
          window.removeEventListener('pointercancel', handlePointerCancel)
          window.removeEventListener('keydown', handleKeyDown, true)
          window.removeEventListener('blur', handleWindowBlur)
        }
      }
    },
    [
      abortSession,
      armSuppressClick,
      itemRefs,
      listRef,
      scheduleAutoScroll,
      stopAutoScroll,
      updateDragFromPointer,
      visible,
    ],
  )

  const handleItemLostPointerCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const cur = sessionRef.current
      if (cur !== null && cur.active && cur.pointerId === event.pointerId) {
        abortSession()
      }
    },
    [abortSession],
  )

  const handleListClickCapture = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    if (suppressClickTimerRef.current !== null) {
      clearTimeout(suppressClickTimerRef.current)
      suppressClickTimerRef.current = null
    }
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const getItemOffsetX = useCallback(
    (index: number): number => computeTabReorderOffsetX(dragState, index),
    [dragState],
  )

  return {
    isReordering: dragState !== null,
    draggingKey: dragState?.fromKey ?? null,
    getItemOffsetX,
    handleItemPointerDown,
    handleItemLostPointerCapture,
    handleListClickCapture,
  }
}
