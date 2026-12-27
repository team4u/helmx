import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react'
import { isImeComposingEvent, isVisibleThrough } from './primitive-helpers.js'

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
  /** A real pointer can leave a nested keyboard choice even when it returns to the same row. */
  onHover?: (index: number) => void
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
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement> | KeyboardEvent) => void
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

export interface ArrowNavigationItem {
  readonly element: HTMLElement
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export function isPlainNavKey(event: UseListKeyboardNavKeyEvent): boolean {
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

export function verticalNavIndex(
  key: string, count: number, current: number, loop: boolean, disabled?: (index: number) => boolean,
): number | undefined {
  if (key === 'Home' || key === 'End') return findEdgeEnabledIndex(count, key === 'End', disabled)
  if (key === 'ArrowUp' || key === 'ArrowDown') return findSteppedEnabledIndex(count, current, key === 'ArrowUp' ? -1 : 1, loop, disabled)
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
    let top: number, bottom: number, viewTop: number, viewBottom: number
    if (containerRect.height > 0 && itemRect.height > 0) {
      const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(container)
        : null
      const topInset = cs ? Math.max(parsePositivePx(cs.paddingTop), parsePositivePx(cs.scrollPaddingTop)) : 0
      const bottomInset = cs ? Math.max(parsePositivePx(cs.paddingBottom), parsePositivePx(cs.scrollPaddingBottom)) : 0
      viewTop = containerRect.top + container.clientTop + topInset
      viewBottom = containerRect.top + container.clientTop + clientHeight - bottomInset
      top = itemRect.top
      bottom = itemRect.bottom
    } else if (item.offsetHeight > 0) {
      viewTop = container.scrollTop
      viewBottom = viewTop + clientHeight
      top = item.offsetTop
      bottom = top + item.offsetHeight
    } else {
      item.scrollIntoView?.({ block: 'nearest' })
      return
    }
    const delta = top < viewTop ? top - viewTop : bottom > viewBottom ? bottom - viewBottom : 0
    const next = Math.min(scrollHeight - clientHeight, Math.max(0, Math.round(container.scrollTop + delta)))
    if (Math.abs(next - container.scrollTop) > 1) container.scrollTop = next
    return
  }
  item.scrollIntoView?.({ block: 'nearest' })
}

/**
 * Suppresses synthetic `mouseenter`/`pointerenter` updates triggered while keyboard
 * navigation scrolls a list under a stationary mouse cursor, unlocking on the first
 * real pointer coordinate change (and optionally syncing the hovered target).
 */
export function useListHoverGuard(): ListHoverGuard {
  const [guard] = useState(() => {
    let locked = false
    let last: { x: number; y: number } | undefined
    let onUnlock: Parameters<ListHoverGuard['lock']>[0]
    let detach: (() => void) | undefined

    const stopListening = () => {
      detach?.()
      detach = undefined
    }
    const unlock = () => {
      locked = false
      onUnlock = undefined
      stopListening()
    }
    const move = ({ clientX: x, clientY: y, target }: MouseEvent) => {
      if (last?.x === x && last.y === y) return
      last = { x, y }
      const notify = onUnlock
      unlock()
      notify?.(target)
    }
    const lock: ListHoverGuard['lock'] = (callback) => {
      locked = true
      onUnlock = callback
      if (detach || typeof window === 'undefined') return
      window.addEventListener('mousemove', move, { passive: true })
      detach = () => window.removeEventListener('mousemove', move)
    }
    const allowHover: ListHoverGuard['allowHover'] = (event) => {
      if (event?.pointerType === 'touch') return false
      const { clientX: x, clientY: y } = event ?? {}
      if (typeof x === 'number' && typeof y === 'number' && (!last || x !== 0 || y !== 0)) last = { x, y }
      return !locked
    }
    return { api: { lock, unlock, allowHover }, stopListening }
  })
  useEffect(() => guard.stopListening, [guard])
  return guard.api
}

export function useListKeyboardNav(options: UseListKeyboardNavOptions): UseListKeyboardNavResult {
  const {
    count, initialIndex = -1, focusItems = false, enabled = true, resetKey,
    scrollActiveItem = true, scrollOnKeyboardOnly = false, scrollContainerRef,
    activeIndex: controlledActiveIndex,
  } = options

  const resolvedInitial = clampNavIndex(initialIndex, count)
  const [selection, setSelection] = useState(() => ({ resetKey, index: resolvedInitial }))
  const reset = selection.resetKey !== resetKey
  if (reset) setSelection({ resetKey, index: resolvedInitial })
  const internalIndex = reset ? resolvedInitial : selection.index
  const activeIndex = controlledActiveIndex ?? internalIndex
  const boundedIndex = options.clearOutOfBounds && activeIndex >= count ? -1 : clampNavIndex(activeIndex, count)
  const effectiveActiveIndex = enabled ? boundedIndex : resolvedInitial

  const hoverGuard = useListHoverGuard()
  const prevRef = useRef({ enabled, count, resetKey })
  const current = { ...options, enabled, activeIndex: effectiveActiveIndex, controlled: controlledActiveIndex !== undefined }
  const latest = useRef(current)
  latest.current = current

  // Keep stable per-index refs across filters and portal remounts. A portal may attach
  // its options after the list owner's effect has run.
  const state = useRef<{ pending?: () => void; movement?: 'hover' | 'keyboard' | 'programmatic' }>({})
  const [list] = useState(() => {
    const items: Array<HTMLElement | null> = []
    const refs = new Map<number, (node: HTMLElement | null) => void>()
    const getItemRef = (index: number) => {
      const cached = refs.get(index)
      if (cached) return cached
      const attach = (node: HTMLElement | null) => {
        if (index < 0) return
        items[index] = node
        const reveal = state.current.pending
        if (!node || !reveal || latest.current.activeIndex !== index) return
        queueMicrotask(() => {
          if (state.current.pending !== reveal || !node.isConnected) return
          state.current.pending = undefined
          reveal()
        })
      }
      refs.set(index, attach)
      return attach
    }
    const move = (index: number, source: NonNullable<typeof state.current.movement>) => {
      const nav = latest.current
      const next = clampNavIndex(index, nav.count)
      if (next === nav.activeIndex) return
      state.current.movement = source
      if (!nav.controlled) {
        nav.activeIndex = next
        setSelection({ resetKey: nav.resetKey, index: next })
      }
      nav.onActiveIndexChange?.(next)
    }
    const hoverIndex = (index: number, event?: ListHoverPointerEvent) => {
      if (!hoverGuard.allowHover(event)) return
      const { enabled, count, isDisabled } = latest.current
      const next = clampNavIndex(index, count)
      if (enabled && next >= 0 && !isDisabled?.(next)) {
        move(next, 'hover')
        latest.current.onHover?.(next)
      }
    }
    const resumeHover = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return
      const { count } = latest.current
      const index = items.findIndex((el, i) => i < count && !!el?.isConnected && el.contains(target))
      if (index >= 0) hoverIndex(index)
    }
    const setActiveIndex = (index: number) => move(index, 'programmatic')
    return { items, move, resumeHover, getItemRef, hoverIndex, setActiveIndex }
  })
  const { items, getItemRef, hoverIndex, setActiveIndex } = list

  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { enabled, count, resetKey }
    if (!enabled || prev.resetKey !== resetKey) {
      state.current.movement = undefined
      hoverGuard.unlock()
    }
    if (controlledActiveIndex === undefined) {
      if (internalIndex !== effectiveActiveIndex) setSelection({ resetKey, index: effectiveActiveIndex })
      return
    }
    if (enabled || prev.enabled || prev.count !== count) {
      if (controlledActiveIndex !== effectiveActiveIndex) latest.current.onActiveIndexChange?.(effectiveActiveIndex)
    }
  }, [enabled, count, resetKey, hoverGuard, effectiveActiveIndex, state, internalIndex, controlledActiveIndex])

  useEffect(() => {
    const source = state.current.movement
    state.current.movement = undefined
    if (!enabled || effectiveActiveIndex < 0 || source === 'hover') return
    if (scrollActiveItem && (!scrollOnKeyboardOnly || source === 'keyboard')) {
      const reveal = () => scrollListItemIntoView(items[effectiveActiveIndex], scrollContainerRef?.current)
      if (items[effectiveActiveIndex]) reveal()
      else state.current.pending = reveal
      return () => { state.current.pending = undefined }
    }
  }, [scrollActiveItem, scrollOnKeyboardOnly, scrollContainerRef, enabled, effectiveActiveIndex, resetKey, items, state])

  const onKeyDown = useCallback((event: UseListKeyboardNavKeyEvent) => {
    if (!isPlainNavKey(event)) return
    const { enabled, count, loop = true, activeIndex, isDisabled, onSelect } = latest.current
    if (!enabled || count <= 0) return
    if (event.key === 'Enter' && onSelect && activeIndex >= 0 && activeIndex < count && !isDisabled?.(activeIndex)) {
      event.preventDefault()
      onSelect(activeIndex)
      return
    }
    const next = verticalNavIndex(event.key, count, activeIndex, loop, isDisabled)
    if (next === undefined) return
    event.preventDefault()
    hoverGuard.lock(list.resumeHover)
    list.move(next, 'keyboard')
    if (next >= 0 && focusItems && event.target instanceof HTMLElement && items.includes(event.target)) {
      items[next]?.focus({ preventScroll: true })
    }
  }, [hoverGuard, list, focusItems, items])

  return { activeIndex: effectiveActiveIndex, setActiveIndex, hoverIndex, onKeyDown, getItemRef }
}

/** Mouse, Enter and Tab must commit the same row, including synthetic last choices. */
export function usePopoverOptions(count: number, enabled: boolean, pick: (index: number) => void, initialIndex = 0, resetKey?: string) {
  const nav = useListKeyboardNav({ count, enabled, initialIndex, onSelect: pick, resetKey })
  const option = (index: number, selected = nav.activeIndex === index) => ({
    ref: nav.getItemRef(index),
    role: 'option',
    active: nav.activeIndex === index,
    'aria-selected': selected,
    onMouseEnter: (event: ReactMouseEvent) => nav.hoverIndex(index, event),
    onClick: () => pick(index),
  })
  return { ...nav, option, pickActive: () => pick(nav.activeIndex) }
}

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type.toLowerCase())
  }
  return false
}

function navigable(root: HTMLElement, selector: string, boundary = root, exclude?: HTMLElement): HTMLElement[] {
  const visible = new Set<HTMLElement>()
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(el =>
    !exclude?.contains(el) && (el as HTMLButtonElement).disabled !== true && isVisibleThrough(el, boundary.parentElement, visible),
  )
}

function closestWithin(container: HTMLElement, target: EventTarget | null, selector: string) {
  const el = target instanceof Element ? target.closest<HTMLElement>(selector) : null
  return el && container.contains(el) ? el : null
}

export function applyRovingTabIndex(items: ReadonlyArray<HTMLElement>, preferred?: HTMLElement | null): HTMLElement | null {
  if (items.length === 0) return null
  const stop = preferred && items.includes(preferred) ? preferred :
    items.find((el) => el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-current') === 'true') ??
    items.find((el) => el.getAttribute('aria-selected') === 'true') ??
    items.find((el) => el.getAttribute('aria-pressed') === 'true') ??
    items.find((el) => el.tabIndex === 0) ?? items[0]!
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
  const { onKeyDown, onFocusCapture, reconcile } = useMemo(() => {
    const hasActions = rowSelector !== undefined && rowActionSelector !== undefined

    // Action focus belongs to the row's primary trigger, which remains the only Tab stop.
    function actionOwner(container: HTMLElement, target: EventTarget | null) {
      if (!hasActions) return
      const action = closestWithin(container, target, rowActionSelector)
      const row = action && closestWithin(container, action, rowSelector)
      if (!row) return
      const primary = navigable(row, itemSelector)[0]
      if (!primary) return
      const actions = navigable(row, rowActionSelector, container, primary)
      const index = actions.indexOf(action)
      if (index >= 0) return { primary, actions, index }
    }

    function sync(container: HTMLElement, items: HTMLElement[], preferred?: HTMLElement | null) {
      if (!items.length) return
      lastStopRef.current = applyRovingTabIndex(items, preferred)
      if (!hasActions) return
      for (const row of container.querySelectorAll<HTMLElement>(rowSelector)) {
        // Most rows have no actions. Avoid a second computed-style scan of their primary triggers.
        if (!row.querySelector(rowActionSelector)) continue
        const primary = navigable(row, itemSelector)[0]
        if (!primary) continue
        for (const action of navigable(row, rowActionSelector, container, primary)) {
          if (action.tabIndex !== -1) action.tabIndex = -1
        }
      }
    }

    function reconcile(container: HTMLElement) {
      const active = container.ownerDocument.activeElement
      const preferred = active === lastStopRef.current ? lastStopRef.current : actionOwner(container, active)?.primary
      sync(container, navigable(container, itemSelector), preferred)
    }

    function onFocusCapture({ currentTarget: container, target }: ReactFocusEvent<HTMLElement>) {
      if (!roving || !enabled) return
      const owner = closestWithin(container, target, itemSelector) ?? actionOwner(container, target)?.primary
      if (owner) sync(container, navigable(container, itemSelector), owner)
    }

    function onKeyDown(event: ReactKeyboardEvent<HTMLElement> | KeyboardEvent) {
      if (!enabled || !isPlainNavKey(event)) return
      const { key, currentTarget: container, target } = event
      if (!(container instanceof HTMLElement)) return
      const jump = key === 'Home' || key === 'End'
      const horizontal = key === 'ArrowLeft' || key === 'ArrowRight'
      const vertical = key === 'ArrowUp' || key === 'ArrowDown'
      if (!jump && !vertical && !horizontal) return
      if (vertical && orientation === 'horizontal') return
      if (horizontal && orientation === 'vertical' && !hasActions) return

      const trigger = closestWithin(container, target, itemSelector)
      const action = trigger || isTextEditableTarget(target) ? undefined : actionOwner(container, target)
      const origin = trigger ?? action?.primary
      if (!origin) return
      const items = navigable(container, itemSelector)
      if (!items.length) return
      const focus = (next: HTMLElement, owner = next) => {
        event.preventDefault()
        if (roving) sync(container, items, owner)
        next.focus()
      }

      if (horizontal && hasActions) {
        if (action && key === 'ArrowLeft') return focus(action.actions[action.index - 1] ?? origin, origin)
        if (key === 'ArrowRight') {
          const row = !action && orientation !== 'horizontal' && closestWithin(container, origin, rowSelector)
          const next = action ? action.actions[action.index + 1] : row && navigable(row, rowActionSelector, container, origin)[0]
          if (next) return focus(next, origin)
          if (action && orientation !== 'grid') return
        }
        if (orientation === 'vertical') return
      }
      const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1
      const next = key === 'Home' ? items[0] : key === 'End' ? items.at(-1)
        : orientation === 'grid' ? resolveGridNavigationNeighbor(items.map(measure), measure(origin), key)
        : items[items.indexOf(origin) + step]
      if (next && (next !== origin || (action && jump))) focus(next)
    }
    return { onKeyDown, onFocusCapture, reconcile }
  }, [itemSelector, orientation, enabled, roving, rowSelector, rowActionSelector])

  useEffect(() => {
    if (!roving || !enabled || containerRef.current === null) return
    const container = containerRef.current
    const sync = () => reconcile(container)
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
