import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { isImeComposingEvent } from './primitive-helpers.js'

export interface UseListKeyboardNavKeyEvent {
  key: string
  target?: EventTarget | null
  keyCode?: number
  isComposing?: boolean
  defaultPrevented?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
  preventDefault(): void
}

export interface UseListKeyboardNavOptions {
  count: number
  initialIndex?: number
  focusItems?: boolean
  scrollActiveItem?: boolean
  scrollOnKeyboardOnly?: boolean
  scrollContainerRef?: RefObject<HTMLElement | null>
  /** Changing the list identity resets its uncontrolled highlight and mouse lock. */
  resetKey?: string
  /** Drop the highlight when the active index falls beyond the end of a changing list. */
  clearOutOfBounds?: boolean
  loop?: boolean
  activeIndex?: number
  onActiveIndexChange?: (index: number) => void
  onSelect?: (index: number) => void
  isDisabled?: (index: number) => boolean
  enabled?: boolean
}

export interface ListHoverPointerEvent {
  pointerType?: string
  clientX?: number
  clientY?: number
}

export interface ListHoverGuard {
  lock: (onUnlockTarget?: (target: EventTarget | null) => void) => void
  unlock: () => void
  allowHover: (event?: ListHoverPointerEvent) => boolean
}

export interface UseListKeyboardNavResult {
  activeIndex: number
  setActiveIndex: (index: number) => void
  hoverIndex: (index: number, event?: ListHoverPointerEvent) => void
  onKeyDown: (event: UseListKeyboardNavKeyEvent) => void
  getItemRef: (index: number) => (node: HTMLElement | null) => void
}

export type ArrowItemNavigationOrientation = 'vertical' | 'horizontal' | 'grid'

export interface UseArrowItemNavigationOptions {
  itemSelector: string
  orientation: ArrowItemNavigationOrientation
  enabled?: boolean
  roving?: boolean
  rowSelector?: string
  rowActionSelector?: string
}

export interface UseArrowItemNavigationResult<T extends HTMLElement = HTMLDivElement> {
  containerRef: RefObject<T | null>
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

export interface ArrowNavigationItem {
  readonly element: HTMLElement
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

function isPlainNavKey(event: UseListKeyboardNavKeyEvent): boolean {
  return (
    event.defaultPrevented !== true &&
    !isImeComposingEvent(event) &&
    event.altKey !== true &&
    event.ctrlKey !== true &&
    event.metaKey !== true &&
    event.shiftKey !== true
  )
}

function clampNavIndex(index: number, count: number): number {
  if (!Number.isFinite(index) || count <= 0 || index < 0) return -1
  const truncated = Math.trunc(index)
  return truncated >= count ? count - 1 : truncated
}

export function findEdgeEnabledIndex(count: number, fromEnd: boolean, isDisabled?: (index: number) => boolean): number {
  for (let i = fromEnd ? count - 1 : 0; fromEnd ? i >= 0 : i < count; i += fromEnd ? -1 : 1) {
    if (isDisabled?.(i) !== true) return i
  }
  return -1
}

export function findSteppedEnabledIndex(
  count: number,
  current: number,
  step: 1 | -1,
  loop: boolean,
  isDisabled?: (index: number) => boolean,
): number {
  if (count <= 0) return -1
  if (current < 0 || current >= count) return findEdgeEnabledIndex(count, step === -1, isDisabled)
  if (loop) {
    for (let offset = 1; offset <= count; offset += 1) {
      const idx = (current + step * offset + count) % count
      if (isDisabled?.(idx) !== true) return idx
    }
    return -1
  }
  for (let idx = current + step; idx >= 0 && idx < count; idx += step) {
    if (isDisabled?.(idx) !== true) return idx
  }
  return isDisabled?.(current) !== true ? current : -1
}

function parsePositivePx(value: string): number {
  const n = Number.parseFloat(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function findVerticalScrollContainers(item: HTMLElement): HTMLElement[] {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return []
  const containers: HTMLElement[] = []
  const doc = item.ownerDocument ?? document
  const view = doc.defaultView ?? window
  for (let cur = item.parentElement; cur !== null; cur = cur.parentElement) {
    if (cur === doc.body || cur === doc.documentElement) break
    const oy = view.getComputedStyle(cur).overflowY
    if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') containers.push(cur)
  }
  return containers
}

function findNearestVerticalScrollContainer(item: HTMLElement): HTMLElement | null {
  return findVerticalScrollContainers(item)[0] ?? null
}

/**
 * Scroll `item` into view strictly along the vertical axis of its nearest
 * scrollable list container (`block: 'nearest'`), without touching `scrollLeft`
 * or scrolling outer document/modal ancestors.
 * Falls back to `item.scrollIntoView({ block: 'nearest' })` only when no local
 * container has layout dimensions (e.g. headless DOM tests).
 */
export function scrollListItemIntoView(
  item: HTMLElement | null | undefined,
  explicitContainer?: HTMLElement | null,
): void {
  if (!item) return
  const container = explicitContainer ?? findNearestVerticalScrollContainer(item)
  if (container !== null && container.clientHeight > 0) {
    const clientHeight = container.clientHeight
    const scrollHeight = container.scrollHeight
    if (scrollHeight <= clientHeight) return
    const containerRect = container.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    const maxTop = Math.max(0, scrollHeight - clientHeight)
    if (containerRect.height > 0 && itemRect.height > 0) {
      const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(container)
        : null
      const topInset = cs ? Math.max(parsePositivePx(cs.paddingTop), parsePositivePx(cs.scrollPaddingTop)) : 0
      const bottomInset = cs ? Math.max(parsePositivePx(cs.paddingBottom), parsePositivePx(cs.scrollPaddingBottom)) : 0
      const viewTop = containerRect.top + container.clientTop + topInset
      const viewBottom = containerRect.top + container.clientTop + clientHeight - bottomInset
      let nextTop = container.scrollTop
      if (itemRect.top < viewTop) nextTop = container.scrollTop - (viewTop - itemRect.top)
      else if (itemRect.bottom > viewBottom) nextTop = container.scrollTop + (itemRect.bottom - viewBottom)
      else return
      const clamped = Math.min(maxTop, Math.max(0, Math.round(nextTop)))
      if (Math.abs(clamped - container.scrollTop) > 1) container.scrollTop = clamped
      return
    }
    if (item.offsetHeight > 0) {
      const curTop = container.scrollTop
      let nextTop = curTop
      if (item.offsetTop < curTop) nextTop = item.offsetTop
      else if (item.offsetTop + item.offsetHeight > curTop + clientHeight) nextTop = item.offsetTop + item.offsetHeight - clientHeight
      const clamped = Math.min(maxTop, Math.max(0, Math.round(nextTop)))
      if (Math.abs(clamped - curTop) > 1) container.scrollTop = clamped
      return
    }
  }
  item.scrollIntoView?.({ block: 'nearest' })
}

/**
 * Suppresses synthetic `mouseenter`/`pointerenter` updates triggered while keyboard
 * navigation scrolls a list under a stationary mouse cursor, unlocking on the first
 * real pointer coordinate change (and optionally syncing the hovered target).
 */
export function useListHoverGuard(): ListHoverGuard {
  const lockedRef = useRef(false)
  const lastPosRef = useRef<{ x: number; y: number } | null>(null)
  const onUnlockTargetRef = useRef<((target: EventTarget | null) => void) | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  const detach = useCallback((): void => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  const unlock = useCallback((): void => {
    lockedRef.current = false
    onUnlockTargetRef.current = null
    detach()
  }, [detach])

  const lock = useCallback((onUnlockTarget?: (target: EventTarget | null) => void): void => {
    lockedRef.current = true
    onUnlockTargetRef.current = onUnlockTarget ?? null
    if (cleanupRef.current !== null || typeof window === 'undefined') return
    const onMouseMove = (ev: MouseEvent): void => {
      const x = ev.clientX
      const y = ev.clientY
      const prev = lastPosRef.current
      if (prev !== null && prev.x === x && prev.y === y) return
      lastPosRef.current = { x, y }
      const cb = onUnlockTargetRef.current
      lockedRef.current = false
      onUnlockTargetRef.current = null
      detach()
      cb?.(ev.target)
    }
    window.addEventListener('mousemove', onMouseMove, { passive: true })
    cleanupRef.current = () => window.removeEventListener('mousemove', onMouseMove)
  }, [detach])

  const allowHover = useCallback((event?: ListHoverPointerEvent): boolean => {
    if (event?.pointerType === 'touch') return false
    if (typeof event?.clientX === 'number' && typeof event?.clientY === 'number') {
      const isZeroStub = event.clientX === 0 && event.clientY === 0 && lastPosRef.current !== null
      if (!isZeroStub) lastPosRef.current = { x: event.clientX, y: event.clientY }
    }
    return !lockedRef.current
  }, [])

  useEffect(() => detach, [detach])

  return useMemo(() => ({ lock, unlock, allowHover }), [lock, unlock, allowHover])
}

export function useListKeyboardNav(options: UseListKeyboardNavOptions): UseListKeyboardNavResult {
  const {
    count,
    initialIndex = -1,
    focusItems = false,
    scrollActiveItem = true,
    scrollOnKeyboardOnly = false,
    scrollContainerRef,
    resetKey,
    clearOutOfBounds = false,
    loop = true,
    activeIndex: controlledActiveIndex,
    onActiveIndexChange,
    onSelect,
    isDisabled,
    enabled = true,
  } = options

  const isControlled = controlledActiveIndex !== undefined
  const resolvedInitial = clampNavIndex(initialIndex, count)
  const [selection, setSelection] = useState(() => ({ resetKey, index: resolvedInitial }))
  const reset = selection.resetKey !== resetKey
  if (reset) setSelection({ resetKey, index: resolvedInitial })
  const internalIndex = reset ? resolvedInitial : selection.index
  const activeIndex = controlledActiveIndex ?? internalIndex
  const boundedIndex = clearOutOfBounds && activeIndex >= count ? -1 : clampNavIndex(activeIndex, count)
  const effectiveActiveIndex = enabled ? boundedIndex : resolvedInitial

  const itemRefs = useRef<Array<HTMLElement | null>>([])
  const refCallbacks = useRef<Map<number, (node: HTMLElement | null) => void>>(new Map())
  const movement = useRef<'hover' | 'keyboard' | 'programmatic' | undefined>(undefined)
  const hoverGuard = useListHoverGuard()
  const prevRef = useRef({ enabled, count, resetKey })
  const latestRef = useRef({ enabled, count, resetKey, loop, isControlled, activeIndex: effectiveActiveIndex, onActiveIndexChange, onSelect, isDisabled })
  latestRef.current = { enabled, count, resetKey, loop, isControlled, activeIndex: effectiveActiveIndex, onActiveIndexChange, onSelect, isDisabled }

  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { enabled, count, resetKey }
    if (!enabled || prev.resetKey !== resetKey) {
      movement.current = undefined
      hoverGuard.unlock()
    }
    if (!isControlled) {
      if (internalIndex !== effectiveActiveIndex) setSelection({ resetKey, index: effectiveActiveIndex })
      return
    }
    if (enabled || prev.enabled || prev.count !== count) {
      if (controlledActiveIndex !== effectiveActiveIndex) latestRef.current.onActiveIndexChange?.(effectiveActiveIndex)
    }
  }, [enabled, count, resetKey, hoverGuard, effectiveActiveIndex, isControlled, internalIndex, controlledActiveIndex])

  useEffect(() => {
    const source = movement.current
    movement.current = undefined
    if (!enabled || effectiveActiveIndex < 0 || source === 'hover') return
    if (scrollActiveItem && (!scrollOnKeyboardOnly || source === 'keyboard')) {
      scrollListItemIntoView(itemRefs.current[effectiveActiveIndex], scrollContainerRef?.current)
    }
  }, [scrollActiveItem, scrollOnKeyboardOnly, scrollContainerRef, enabled, effectiveActiveIndex, resetKey])

  const commitActiveIndex = useCallback((nextIndex: number, source: NonNullable<typeof movement.current>) => {
    const current = latestRef.current
    const next = clampNavIndex(nextIndex, current.count)
    if (next === current.activeIndex) return
    movement.current = source
    if (!current.isControlled) {
      current.activeIndex = next
      setSelection({ resetKey: current.resetKey, index: next })
    }
    current.onActiveIndexChange?.(next)
  }, [])

  const setActiveIndex = useCallback((nextIndex: number) => {
    commitActiveIndex(nextIndex, 'programmatic')
  }, [commitActiveIndex])

  const hoverIndex = useCallback((nextIndex: number, event?: ListHoverPointerEvent) => {
    if (!hoverGuard.allowHover(event)) return
    const { enabled: en, count: c, isDisabled: dis } = latestRef.current
    if (!en || c <= 0) return
    const clamped = clampNavIndex(nextIndex, c)
    if (clamped < 0 || dis?.(clamped) === true) return
    commitActiveIndex(clamped, 'hover')
  }, [hoverGuard, commitActiveIndex])

  const onKeyDown = useCallback(
    (event: UseListKeyboardNavKeyEvent) => {
      if (!isPlainNavKey(event)) return
      const { enabled: en, count: c, loop: lp, activeIndex: cur, isDisabled: dis, onSelect: sel } = latestRef.current
      if (!en || c <= 0) return

      let next = -2
      if (event.key === 'ArrowDown') next = findSteppedEnabledIndex(c, cur, 1, lp, dis)
      else if (event.key === 'ArrowUp') next = findSteppedEnabledIndex(c, cur, -1, lp, dis)
      else if (event.key === 'Home') next = findEdgeEnabledIndex(c, false, dis)
      else if (event.key === 'End') next = findEdgeEnabledIndex(c, true, dis)
      else if (event.key === 'Enter' && sel && cur >= 0 && cur < c && dis?.(cur) !== true) {
        event.preventDefault()
        sel(cur)
        return
      }
      if (next !== -2) {
        event.preventDefault()
        hoverGuard.lock((target) => {
          if (!(target instanceof Node)) return
          const { enabled: nowEnabled, count: nowCount, isDisabled: nowDis } = latestRef.current
          if (!nowEnabled || nowCount <= 0) return
          for (let i = 0; i < nowCount; i += 1) {
            const el = itemRefs.current[i]
            if (el !== null && el !== undefined && el.isConnected && el.contains(target)) {
              if (nowDis?.(i) !== true) commitActiveIndex(i, 'hover')
              return
            }
          }
        })
        commitActiveIndex(next, 'keyboard')
        if (next >= 0 && focusItems && event.target instanceof HTMLElement && itemRefs.current.includes(event.target)) {
          itemRefs.current[next]?.focus({ preventScroll: true })
        }
      }
    },
    [hoverGuard, commitActiveIndex, focusItems],
  )

  const getItemRef = useCallback((index: number) => {
    let cb = refCallbacks.current.get(index)
    if (!cb) {
      cb = (node: HTMLElement | null) => { if (index >= 0) itemRefs.current[index] = node }
      refCallbacks.current.set(index, cb)
    }
    return cb
  }, [])

  return { activeIndex: effectiveActiveIndex, setActiveIndex, hoverIndex, onKeyDown, getItemRef }
}

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type.toLowerCase())
  }
  return false
}

function isElementNavigable(element: HTMLElement, boundary: HTMLElement, visible: Set<HTMLElement>): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
  if ((element as HTMLButtonElement).disabled === true || element.getAttribute('aria-disabled') === 'true') return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (let cur: HTMLElement | null = element; cur !== null; cur = cur === boundary ? null : cur.parentElement) {
      if (visible.has(cur)) break
      const s = window.getComputedStyle(cur)
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
    }
    // Only share verified paths within this synchronous scan. A later render can hide any ancestor.
    for (let cur: HTMLElement | null = element; cur && !visible.has(cur); cur = cur.parentElement) {
      visible.add(cur)
      if (cur === boundary) break
    }
  }
  return true
}

export function collectArrowNavigationItems(container: HTMLElement, itemSelector: string): HTMLElement[] {
  const visible = new Set<HTMLElement>()
  return Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).filter((el) => isElementNavigable(el, container, visible))
}

function collectRowActions(
  row: HTMLElement,
  container: HTMLElement,
  rowActionSelector: string,
  primaryTrigger: HTMLElement | null,
): HTMLElement[] {
  const visible = new Set<HTMLElement>()
  return Array.from(row.querySelectorAll<HTMLElement>(rowActionSelector)).filter(
    (el) => el !== primaryTrigger && !(primaryTrigger !== null && primaryTrigger.contains(el)) && isElementNavigable(el, container, visible),
  )
}

export function resolveArrowNavigationOwner(
  container: HTMLElement,
  itemSelector: string,
  target: EventTarget | null,
): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const owner = target.closest(itemSelector)
  return owner !== null && container.contains(owner) ? (owner as HTMLElement) : null
}

function resolveRowActionOwner(
  container: HTMLElement,
  itemSelector: string,
  rowSelector: string,
  rowActionSelector: string,
  target: EventTarget | null,
) {
  if (!(target instanceof Element)) return null
  const action = target.closest<HTMLElement>(rowActionSelector)
  if (action === null || !container.contains(action)) return null
  const row = action.closest<HTMLElement>(rowSelector)
  if (row === null || !container.contains(row)) return null
  const primaryTrigger = collectArrowNavigationItems(row, itemSelector)[0] ?? null
  if (primaryTrigger === null) return null
  const actions = collectRowActions(row, container, rowActionSelector, primaryTrigger)
  const actionIndex = actions.indexOf(action)
  return actionIndex < 0 ? null : { primaryTrigger, actions, actionIndex }
}

export function applyRovingTabIndex(items: ReadonlyArray<HTMLElement>, preferred?: HTMLElement | null): HTMLElement | null {
  if (items.length === 0) return null
  const stop =
    [
      preferred ?? null,
      items.find((el) => el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-current') === 'true') ?? null,
      items.find((el) => el.getAttribute('aria-selected') === 'true') ?? null,
      items.find((el) => el.getAttribute('aria-pressed') === 'true') ?? null,
      items.find((el) => el.tabIndex === 0) ?? null,
      items[0] ?? null,
    ].find((c) => c !== null && items.includes(c)) ?? null
  for (const item of items) {
    const next = item === stop ? 0 : -1
    if (item.tabIndex !== next) item.tabIndex = next
  }
  return stop
}

export function resolveGridNavigationNeighbor(
  items: ReadonlyArray<ArrowNavigationItem>,
  current: ArrowNavigationItem,
  direction: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown',
): HTMLElement | null {
  const fromX = current.left + current.width / 2
  const fromY = current.top + current.height / 2
  const horizontal = direction === 'ArrowLeft' || direction === 'ArrowRight'
  const sign = direction === 'ArrowLeft' || direction === 'ArrowUp' ? -1 : 1
  let best: { element: HTMLElement; score: number } | null = null
  for (const item of items) {
    if (item.element === current.element) continue
    const toX = item.left + item.width / 2
    const toY = item.top + item.height / 2
    const axis = horizontal ? toX - fromX : toY - fromY
    if (axis * sign <= 0) continue
    const score = Math.abs(axis) + (horizontal ? Math.abs(toY - fromY) : Math.abs(toX - fromX)) * 3
    if (best === null || score < best.score) best = { element: item.element, score }
  }
  return best?.element ?? null
}

function measure(element: HTMLElement): ArrowNavigationItem {
  const r = element.getBoundingClientRect()
  return { element, left: r.left, top: r.top, width: r.width, height: r.height }
}

export function useArrowItemNavigation<T extends HTMLElement = HTMLDivElement>(
  options: UseArrowItemNavigationOptions,
): UseArrowItemNavigationResult<T> {
  const { itemSelector, orientation, enabled = true, roving = false, rowSelector, rowActionSelector } = options
  const containerRef = useRef<T | null>(null)
  const lastStopRef = useRef<HTMLElement | null>(null)
  const hasRowActions = rowSelector !== undefined && rowActionSelector !== undefined

  const syncRoving = useCallback(
    (container: HTMLElement, items: ReadonlyArray<HTMLElement>, preferred?: HTMLElement | null) => {
      lastStopRef.current = applyRovingTabIndex(items, preferred)
      if (!hasRowActions) return
      for (const row of container.querySelectorAll<HTMLElement>(rowSelector)) {
        // Most rows have no actions. Avoid a second computed-style scan of their primary triggers.
        if (!row.querySelector(rowActionSelector)) continue
        const primary = collectArrowNavigationItems(row, itemSelector)[0] ?? null
        if (primary === null) continue
        for (const action of collectRowActions(row, container, rowActionSelector, primary)) {
          if (action.tabIndex !== -1) action.tabIndex = -1
        }
      }
    },
    [hasRowActions, itemSelector, rowSelector, rowActionSelector],
  )

  const focusItem = useCallback(
    (
      event: ReactKeyboardEvent<HTMLElement>,
      container: HTMLElement,
      items: ReadonlyArray<HTMLElement>,
      target: HTMLElement,
      rovingOwner: HTMLElement = target,
    ) => {
      event.preventDefault()
      if (roving) syncRoving(container, items, rovingOwner)
      target.focus()
    },
    [roving, syncRoving],
  )

  const resolveNextItem = (
    items: ReadonlyArray<HTMLElement>,
    origin: HTMLElement,
    key: string,
  ): HTMLElement | null => {
    if (key === 'Home') return items[0] ?? null
    if (key === 'End') return items[items.length - 1] ?? null
    if (orientation === 'grid') {
      return resolveGridNavigationNeighbor(items.map(measure), measure(origin), key as 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown')
    }
    const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1
    return items[items.indexOf(origin) + step] ?? null
  }

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!enabled || !isPlainNavKey(event)) return
      const { key } = event
      const isVerticalKey = key === 'ArrowDown' || key === 'ArrowUp'
      const isHorizontalKey = key === 'ArrowLeft' || key === 'ArrowRight'
      const isJumpKey = key === 'Home' || key === 'End'
      const allowsVertical = orientation === 'vertical' || orientation === 'grid'
      const allowsHorizontal = orientation === 'horizontal' || orientation === 'grid' || (orientation === 'vertical' && hasRowActions)
      if (!isJumpKey && !(allowsVertical && isVerticalKey) && !(allowsHorizontal && isHorizontalKey)) return

      const container = event.currentTarget
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return

      const current = resolveArrowNavigationOwner(container, itemSelector, event.target)
      const actionOwner = current === null && hasRowActions && !isTextEditableTarget(event.target)
        ? resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, event.target)
        : null
      const origin = current ?? actionOwner?.primaryTrigger
      if (!origin) return

      if (key === 'ArrowRight' && hasRowActions) {
        const row = origin.closest<HTMLElement>(rowSelector)
        const followingAction = actionOwner
          ? actionOwner.actions[actionOwner.actionIndex + 1]
          : orientation !== 'horizontal' && row && container.contains(row)
            ? collectRowActions(row, container, rowActionSelector, origin)[0]
            : undefined
        if (followingAction) {
          focusItem(event, container, items, followingAction, origin)
          return
        }
        if (orientation === 'vertical' || (actionOwner && orientation !== 'grid')) return
      }
      if (key === 'ArrowLeft') {
        if (actionOwner) {
          focusItem(event, container, items, actionOwner.actions[actionOwner.actionIndex - 1] ?? origin, origin)
          return
        }
        if (orientation === 'vertical') return
      }
      const next = resolveNextItem(items, origin, key)
      if (next !== null && (next !== origin || (actionOwner && isJumpKey))) focusItem(event, container, items, next)
    },
    [enabled, orientation, hasRowActions, itemSelector, rowSelector, rowActionSelector, focusItem],
  )

  const onFocusCapture = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      if (!roving || !enabled) return
      const container = event.currentTarget
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return
      const owner =
        resolveArrowNavigationOwner(container, itemSelector, event.target) ??
        (hasRowActions ? resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, event.target)?.primaryTrigger ?? null : null)
      if (owner !== null) syncRoving(container, items, owner)
    },
    [roving, enabled, itemSelector, hasRowActions, rowSelector, rowActionSelector, syncRoving],
  )

  useEffect(() => {
    if (!roving || !enabled || containerRef.current === null) return
    const container = containerRef.current
    const sync = () => {
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return
      const active = container.ownerDocument.activeElement
      let preferred: HTMLElement | null = lastStopRef.current !== null && active === lastStopRef.current ? lastStopRef.current : null
      if (preferred === null && hasRowActions && active instanceof Element && container.contains(active)) {
        preferred = resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, active)?.primaryTrigger ?? null
      }
      syncRoving(container, items, preferred)
    }
    sync()
    // A virtualizer can replace the mounted triggers without rendering this parent.
    const windows = container.querySelectorAll('.helmx-virtual-rows')
    if (!windows.length || typeof MutationObserver === 'undefined') return
    const observer = new MutationObserver(sync)
    for (const viewport of windows) observer.observe(viewport, { childList: true })
    return () => observer.disconnect()
  })

  return { containerRef, onKeyDown, onFocusCapture }
}
