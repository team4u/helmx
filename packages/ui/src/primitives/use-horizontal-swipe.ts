import { useEffect, useRef, type RefObject } from 'react'
import {
  beginHorizontalSwipe,
  endHorizontalSwipe,
  hasActiveHorizontalSwipeSelection,
  isHorizontalSwipeExcludedTarget,
  moveHorizontalSwipe,
  resolveAdjacentSwipeValue,
  type HorizontalSwipeSession,
} from './horizontal-swipe-model.js'

/** Target element passed to horizontal swipe hooks (supports both callback-ref state and `RefObject`). */
export type HorizontalSwipeTarget = HTMLElement | null | RefObject<HTMLElement | null>

export interface UseHorizontalSwipeOptions {
  /** Whether horizontal swipe handling is active (default `true`). */
  enabled?: boolean
  /** Whether swiping left (moving toward next item) is currently possible. */
  canSwipeLeft?: boolean
  /** Whether swiping right (moving toward previous item) is currently possible. */
  canSwipeRight?: boolean
  /** Invoked when a qualifying leftward swipe completes. */
  onSwipeLeft?: () => void
  /** Invoked when a qualifying rightward swipe completes. */
  onSwipeRight?: () => void
  /** System edge guard width in px (default `28`). */
  edgeGuardPx?: number
  /** Horizontal dominance ratio (`|dx| > |dy| * ratio`, default `1.5`). */
  directionRatio?: number
  /** Minimum horizontal distance in px (default `48`). */
  thresholdPx?: number
  /** Extra CSS classes whose subtrees should be excluded from swipe handling. */
  excludedClasses?: ReadonlyArray<string>
  /** Stop `touchend` propagation when a swipe triggers a callback (default `true`). */
  stopPropagationOnSwipe?: boolean
}

function resolveTargetElement(target: HorizontalSwipeTarget): HTMLElement | null {
  if (target === null) return null
  if ('current' in target) return target.current
  return target
}

/**
 * Passive touch horizontal-swipe hook (`@helmx/ui`).
 *
 * Uses `{ passive: true }` listeners so native vertical scrolling is never blocked,
 * and skips form controls, code/table blocks, `[role="tablist"]`, `[data-swipe-ignore]`,
 * horizontally scrollable containers, and active text selections.
 */
export function useHorizontalSwipe(
  target: HorizontalSwipeTarget,
  options: UseHorizontalSwipeOptions,
): void {
  const {
    enabled = true,
    canSwipeLeft,
    canSwipeRight,
    onSwipeLeft,
    onSwipeRight,
    edgeGuardPx,
    directionRatio,
    thresholdPx,
    excludedClasses,
    stopPropagationOnSwipe = true,
  } = options

  const latestRef = useRef({
    canSwipeLeft: (canSwipeLeft ?? onSwipeLeft !== undefined) && onSwipeLeft !== undefined,
    canSwipeRight: (canSwipeRight ?? onSwipeRight !== undefined) && onSwipeRight !== undefined,
    onSwipeLeft,
    onSwipeRight,
    edgeGuardPx,
    directionRatio,
    thresholdPx,
    excludedClasses,
    stopPropagationOnSwipe,
  })
  latestRef.current = {
    canSwipeLeft: (canSwipeLeft ?? onSwipeLeft !== undefined) && onSwipeLeft !== undefined,
    canSwipeRight: (canSwipeRight ?? onSwipeRight !== undefined) && onSwipeRight !== undefined,
    onSwipeLeft,
    onSwipeRight,
    edgeGuardPx,
    directionRatio,
    thresholdPx,
    excludedClasses,
    stopPropagationOnSwipe,
  }

  const resolvedEl = resolveTargetElement(target)

  useEffect(() => {
    const el = resolveTargetElement(target)
    if (!enabled || el === null) return

    let session: HorizontalSwipeSession | null = null

    const onTouchStart = (event: TouchEvent): void => {
      session = null
      if (event.touches.length !== 1) return
      const touch = event.touches[0]
      if (touch === undefined) return
      const current = latestRef.current
      if (!current.canSwipeLeft && !current.canSwipeRight) return
      const doc = el.ownerDocument
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      if (hasActiveHorizontalSwipeSelection(win)) return
      if (
        isHorizontalSwipeExcludedTarget(event.target, el, {
          ...(current.excludedClasses !== undefined ? { excludedClasses: current.excludedClasses } : {}),
        })
      ) {
        return
      }
      const viewportWidth = win?.innerWidth ?? el.clientWidth
      session = beginHorizontalSwipe({
        x: touch.clientX,
        y: touch.clientY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
        viewportWidth,
        canSwipeLeft: current.canSwipeLeft,
        canSwipeRight: current.canSwipeRight,
        ...(current.edgeGuardPx !== undefined ? { edgeGuardPx: current.edgeGuardPx } : {}),
        ...(current.directionRatio !== undefined ? { directionRatio: current.directionRatio } : {}),
        ...(current.thresholdPx !== undefined ? { thresholdPx: current.thresholdPx } : {}),
      })
    }

    const onTouchMove = (event: TouchEvent): void => {
      if (session === null) return
      if (event.touches.length !== 1) {
        session = null
        return
      }
      const touch = event.touches[0]
      if (touch === undefined) {
        session = null
        return
      }
      session = moveHorizontalSwipe(session, {
        x: touch.clientX,
        y: touch.clientY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
      })
      if (session.phase === 'canceled') {
        session = null
      }
    }

    const onTouchEnd = (event: TouchEvent): void => {
      const active = session
      session = null
      if (active === null) return
      const touch = event.changedTouches[0]
      const doc = el.ownerDocument
      const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
      const direction = endHorizontalSwipe(active, {
        x: touch?.clientX ?? active.lastX,
        y: touch?.clientY ?? active.lastY,
        timeMs: event.timeStamp > 0 ? event.timeStamp : Date.now(),
        hasNonCollapsedSelection: hasActiveHorizontalSwipeSelection(win),
      })
      if (direction === null) return
      const current = latestRef.current
      if (direction === 'left' && current.canSwipeLeft && current.onSwipeLeft !== undefined) {
        if (current.stopPropagationOnSwipe) event.stopPropagation()
        current.onSwipeLeft()
      } else if (direction === 'right' && current.canSwipeRight && current.onSwipeRight !== undefined) {
        if (current.stopPropagationOnSwipe) event.stopPropagation()
        current.onSwipeRight()
      }
    }

    const onTouchCancel = (): void => {
      session = null
    }

    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('touchmove', onTouchMove, { passive: true })
    el.addEventListener('touchend', onTouchEnd, { passive: true })
    el.addEventListener('touchcancel', onTouchCancel, { passive: true })
    return () => {
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('touchmove', onTouchMove)
      el.removeEventListener('touchend', onTouchEnd)
      el.removeEventListener('touchcancel', onTouchCancel)
    }
  }, [target, resolvedEl, enabled])
}

export interface UseTabSwipeOptions<T extends string = string> {
  /** Ordered tab/mode values (`left` swipe moves to `index + 1`, `right` swipe moves to `index - 1`). */
  items: ReadonlyArray<T>
  /** Currently active tab/mode value. */
  value: T | undefined
  /** Invoked when a qualifying horizontal swipe selects an adjacent tab/mode. */
  onValueChange?: (next: T) => void
  /** Whether horizontal tab swipe is enabled (default `true`). */
  enabled?: boolean
  /** System edge guard width in px (default `28`). */
  edgeGuardPx?: number
  /** Horizontal dominance ratio (`|dx| > |dy| * ratio`, default `1.5`). */
  directionRatio?: number
  /** Minimum horizontal distance in px (default `48`). */
  thresholdPx?: number
  /** Extra CSS classes whose subtrees should be excluded from swipe handling. */
  excludedClasses?: ReadonlyArray<string>
  /** Stop `touchend` propagation when a swipe switches tabs (default `true`). */
  stopPropagationOnSwipe?: boolean
}

/**
 * Container-level horizontal swipe-to-switch-tab hook (`@helmx/ui`).
 *
 * Works regardless of whether the `<Tabs>` / `<SegmentedControl>` header lives in a
 * topbar, toolbar, or dialog header—attach this hook directly to the panel container.
 */
export function useTabSwipe<T extends string = string>(
  target: HorizontalSwipeTarget,
  options: UseTabSwipeOptions<T>,
): void {
  const {
    items,
    value,
    onValueChange,
    enabled = true,
    edgeGuardPx,
    directionRatio,
    thresholdPx,
    excludedClasses,
    stopPropagationOnSwipe,
  } = options

  const nextLeft = resolveAdjacentSwipeValue(items, value, 'left')
  const nextRight = resolveAdjacentSwipeValue(items, value, 'right')

  useHorizontalSwipe(target, {
    enabled: enabled && onValueChange !== undefined && items.length >= 2,
    canSwipeLeft: nextLeft !== null,
    canSwipeRight: nextRight !== null,
    onSwipeLeft:
      nextLeft !== null && onValueChange !== undefined
        ? () => onValueChange(nextLeft)
        : undefined,
    onSwipeRight:
      nextRight !== null && onValueChange !== undefined
        ? () => onValueChange(nextRight)
        : undefined,
    ...(edgeGuardPx !== undefined ? { edgeGuardPx } : {}),
    ...(directionRatio !== undefined ? { directionRatio } : {}),
    ...(thresholdPx !== undefined ? { thresholdPx } : {}),
    ...(excludedClasses !== undefined ? { excludedClasses } : {}),
    ...(stopPropagationOnSwipe !== undefined ? { stopPropagationOnSwipe } : {}),
  })
}
