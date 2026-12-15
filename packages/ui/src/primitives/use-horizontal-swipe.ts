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

export type HorizontalSwipeTarget = HTMLElement | null | RefObject<HTMLElement | null>

interface HorizontalSwipeConfig {
  enabled?: boolean
  edgeGuardPx?: number
  directionRatio?: number
  thresholdPx?: number
  excludedClasses?: ReadonlyArray<string>
  stopPropagationOnSwipe?: boolean
}

export interface UseHorizontalSwipeOptions extends HorizontalSwipeConfig {
  canSwipeLeft?: boolean
  canSwipeRight?: boolean
  onSwipeLeft?: () => void
  onSwipeRight?: () => void
}

export interface UseTabSwipeOptions<T extends string = string> extends HorizontalSwipeConfig {
  items: ReadonlyArray<T>
  value: T | undefined
  onValueChange?: (next: T) => void
}

const resolveEl = (t: HorizontalSwipeTarget): HTMLElement | null => (t === null ? null : 'current' in t ? t.current : t)
const eventTime = (e: TouchEvent): number => (e.timeStamp > 0 ? e.timeStamp : Date.now())
const ownerWin = (el: HTMLElement): Window | null => el.ownerDocument.defaultView ?? (typeof window !== 'undefined' ? window : null)
const canDirs = (o: UseHorizontalSwipeOptions) => ({
  left: (o.canSwipeLeft ?? o.onSwipeLeft !== undefined) && o.onSwipeLeft !== undefined,
  right: (o.canSwipeRight ?? o.onSwipeRight !== undefined) && o.onSwipeRight !== undefined,
})

/** Passive touch horizontal-swipe hook (`@helmx/ui`). */
export function useHorizontalSwipe(target: HorizontalSwipeTarget, options: UseHorizontalSwipeOptions): void {
  const { enabled = true } = options
  const latestRef = useRef(options)
  latestRef.current = options
  const resolvedEl = resolveEl(target)

  useEffect(() => {
    const el = resolveEl(target)
    if (!enabled || el === null) return

    let session: HorizontalSwipeSession | null = null

    const onStart = (e: TouchEvent): void => {
      session = null
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      const cur = latestRef.current
      const { left: canSwipeLeft, right: canSwipeRight } = canDirs(cur)
      if (!touch || (!canSwipeLeft && !canSwipeRight)) return
      const win = ownerWin(el)
      if (hasActiveHorizontalSwipeSelection(win) || isHorizontalSwipeExcludedTarget(e.target, el, cur.excludedClasses ? { excludedClasses: cur.excludedClasses } : undefined)) return
      session = beginHorizontalSwipe({
        x: touch.clientX, y: touch.clientY, timeMs: eventTime(e), viewportWidth: win?.innerWidth ?? el.clientWidth,
        canSwipeLeft, canSwipeRight,
        ...(cur.edgeGuardPx !== undefined ? { edgeGuardPx: cur.edgeGuardPx } : {}),
        ...(cur.directionRatio !== undefined ? { directionRatio: cur.directionRatio } : {}),
        ...(cur.thresholdPx !== undefined ? { thresholdPx: cur.thresholdPx } : {}),
      })
    }

    const onMove = (e: TouchEvent): void => {
      if (session === null) return
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      if (!touch) { session = null; return }
      session = moveHorizontalSwipe(session, { x: touch.clientX, y: touch.clientY, timeMs: eventTime(e) })
      if (session.phase === 'canceled') session = null
    }

    const onEnd = (e: TouchEvent): void => {
      const active = session
      session = null
      if (active === null) return
      const touch = e.changedTouches[0]
      const dir = endHorizontalSwipe(active, {
        x: touch?.clientX ?? active.lastX, y: touch?.clientY ?? active.lastY, timeMs: eventTime(e),
        hasNonCollapsedSelection: hasActiveHorizontalSwipeSelection(ownerWin(el)),
      })
      if (dir === null) return
      const cur = latestRef.current
      const { left, right } = canDirs(cur)
      const cb = dir === 'left' ? (left ? cur.onSwipeLeft : undefined) : right ? cur.onSwipeRight : undefined
      if (cb) { if (cur.stopPropagationOnSwipe ?? true) e.stopPropagation(); cb() }
    }

    const onCancel = (): void => { session = null }
    const pairs: ReadonlyArray<[keyof HTMLElementEventMap, EventListener]> = [
      ['touchstart', onStart as EventListener],
      ['touchmove', onMove as EventListener],
      ['touchend', onEnd as EventListener],
      ['touchcancel', onCancel],
    ]
    for (const [type, fn] of pairs) el.addEventListener(type, fn, { passive: true })
    return () => { for (const [type, fn] of pairs) el.removeEventListener(type, fn) }
  }, [target, resolvedEl, enabled])
}

/** Container-level horizontal swipe-to-switch-tab hook (`@helmx/ui`). */
export function useTabSwipe<T extends string = string>(
  target: HorizontalSwipeTarget,
  { items, value, onValueChange, enabled = true, ...rest }: UseTabSwipeOptions<T>,
): void {
  const nextLeft = resolveAdjacentSwipeValue(items, value, 'left')
  const nextRight = resolveAdjacentSwipeValue(items, value, 'right')

  useHorizontalSwipe(target, {
    ...rest,
    enabled: enabled && onValueChange !== undefined && items.length >= 2,
    canSwipeLeft: nextLeft !== null,
    canSwipeRight: nextRight !== null,
    onSwipeLeft: nextLeft !== null && onValueChange ? () => onValueChange(nextLeft) : undefined,
    onSwipeRight: nextRight !== null && onValueChange ? () => onValueChange(nextRight) : undefined,
  })
}
