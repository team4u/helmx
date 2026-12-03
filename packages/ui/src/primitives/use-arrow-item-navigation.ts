import { useCallback, useEffect, useRef, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'

export type ArrowItemNavigationOrientation = 'vertical' | 'grid'

export interface UseArrowItemNavigationOptions {
  /**
   * CSS selector matching the focusable items inside the container. Arrow keys
   * only act when the event target is inside a matching item, so sibling
   * controls (row action menus, switches) keep their own key handling.
   */
  itemSelector: string
  /**
   * `'vertical'`: ArrowUp / ArrowDown walk the items in DOM order (lists).
   * `'grid'`: all four arrows move to the spatially nearest item (card grids).
   * Home / End jump to the first / last item in both modes.
   */
  orientation: ArrowItemNavigationOrientation
  /** Set `false` to leave arrow keys untouched (e.g. a grid whose items are all plain static cards). */
  enabled?: boolean
  /**
   * Roving tabindex (WAI-ARIA composite pattern): exactly one item stays in the
   * Tab order (`tabIndex=0`, following focus; initially the `[aria-current="page"]`
   * item, else the first) while the others drop to `-1`, so Tab enters the list
   * at the active row and leaves it right after. Keep roved items' `tabIndex`
   * prop undefined so React never fights the imperative value.
   */
  roving?: boolean
}

export interface UseArrowItemNavigationResult<T extends HTMLElement = HTMLDivElement> {
  /** Attach to the container element (required for `roving`). */
  containerRef: RefObject<T | null>
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  /** Attach to the container element (required for `roving`): keeps the tab stop on the focused item. */
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

const MODIFIER_KEYS = ['altKey', 'ctrlKey', 'metaKey'] as const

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

/** Collect the navigable items under a container in DOM order, skipping inert / hidden / disabled nodes. */
export function collectArrowNavigationItems(container: HTMLElement, itemSelector: string): HTMLElement[] {
  const items: HTMLElement[] = []
  for (const element of Array.from(container.querySelectorAll<HTMLElement>(itemSelector))) {
    if (element.closest('[inert], [aria-hidden="true"]') !== null) continue
    if ((element as HTMLButtonElement).disabled === true || element.getAttribute('aria-disabled') === 'true') continue
    items.push(element)
  }
  return items
}

/** Resolve the item that owns the event target (the closest matching item inside the container). */
export function resolveArrowNavigationOwner(
  container: HTMLElement,
  itemSelector: string,
  target: EventTarget | null,
): HTMLElement | null {
  if (!(target instanceof Element)) return null
  const owner = target.closest(itemSelector)
  if (owner === null || !container.contains(owner)) return null
  return owner as HTMLElement
}

/**
 * Normalize the roving tab stop: keep `preferred` (the focused item) when it is
 * still navigable, else the `aria-current="page"` item, else the item that
 * already owns `tabIndex=0`, else the first one; every other item drops to
 * `-1`. Returns the tab-stop item.
 */
export function applyRovingTabIndex(
  items: ReadonlyArray<HTMLElement>,
  preferred?: HTMLElement | null,
): HTMLElement | null {
  if (items.length === 0) return null
  const candidates = [
    preferred ?? null,
    items.find((item) => item.getAttribute('aria-current') === 'page') ?? null,
    items.find((item) => item.tabIndex === 0) ?? null,
    items[0] ?? null,
  ]
  const stop = candidates.find((candidate) => candidate !== null && items.includes(candidate)) ?? null
  for (const item of items) {
    const next = item === stop ? 0 : -1
    if (item.tabIndex !== next) item.tabIndex = next
  }
  return stop
}

function center(rect: RectLike): { x: number; y: number } {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
}

/**
 * Spatial neighbour for grid navigation: among the items whose center lies in
 * the requested direction, prefer the one with the smallest perpendicular
 * offset (same row / column) and then the nearest along the axis. Perpendicular
 * offset weighs three times the axis distance so a slightly taller card never
 * steals the focus from the card directly below.
 */
export function resolveGridNavigationNeighbor(
  items: ReadonlyArray<ArrowNavigationItem>,
  current: ArrowNavigationItem,
  direction: 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown',
): HTMLElement | null {
  const from = center(current)
  const horizontal = direction === 'ArrowLeft' || direction === 'ArrowRight'
  const sign = direction === 'ArrowLeft' || direction === 'ArrowUp' ? -1 : 1
  let best: { element: HTMLElement; score: number } | null = null
  for (const item of items) {
    if (item.element === current.element) continue
    const to = center(item)
    const axis = horizontal ? to.x - from.x : to.y - from.y
    if (axis * sign <= 0) continue
    const perpendicular = horizontal ? Math.abs(to.y - from.y) : Math.abs(to.x - from.x)
    const score = Math.abs(axis) + perpendicular * 3
    if (best === null || score < best.score) {
      best = { element: item.element, score }
    }
  }
  return best?.element ?? null
}

function measure(element: HTMLElement): ArrowNavigationItem {
  const rect = element.getBoundingClientRect()
  return { element, left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

/**
 * Move focus between real focusable items (buttons) with the arrow keys.
 *
 * Why a separate hook from `useListKeyboardNav`: that one drives a highlighted
 * index over non-focusable popover rows; this one roves *actual focus* across
 * the tabbable items of a roster list or card grid. Modifier chords are ignored
 * so host shortcuts (e.g. Alt+ArrowUp) stay free. With `roving`, the container
 * also owns a WAI-ARIA roving tab stop (one Tab entry per list).
 */
export function useArrowItemNavigation<T extends HTMLElement = HTMLDivElement>(
  options: UseArrowItemNavigationOptions,
): UseArrowItemNavigationResult<T> {
  const { itemSelector, orientation, enabled = true, roving = false } = options
  const containerRef = useRef<T | null>(null)
  // The item that last owned the roving tab stop; survives re-renders so a newly
  // mounted row (default tabIndex 0) never steals the Tab entry.
  const lastStopRef = useRef<HTMLElement | null>(null)

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!enabled) return
      if (event.defaultPrevented || event.nativeEvent.isComposing) return
      if (MODIFIER_KEYS.some((key) => event[key])) return
      const key = event.key
      const isVerticalKey = key === 'ArrowDown' || key === 'ArrowUp'
      const isHorizontalKey = key === 'ArrowLeft' || key === 'ArrowRight'
      const isJumpKey = key === 'Home' || key === 'End'
      if (!isVerticalKey && !isJumpKey && !(orientation === 'grid' && isHorizontalKey)) return

      const container = event.currentTarget
      const current = resolveArrowNavigationOwner(container, itemSelector, event.target)
      if (current === null) return
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return

      let next: HTMLElement | null = null
      if (isJumpKey) {
        next = key === 'Home' ? (items[0] ?? null) : (items[items.length - 1] ?? null)
      } else if (orientation === 'grid') {
        next = resolveGridNavigationNeighbor(
          items.map(measure),
          measure(current),
          key as 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown',
        )
      } else {
        const step = key === 'ArrowDown' ? 1 : -1
        next = items[items.indexOf(current) + step] ?? null
      }
      if (next === null || next === current) return
      event.preventDefault()
      if (roving) lastStopRef.current = applyRovingTabIndex(items, next)
      next.focus()
    },
    [itemSelector, orientation, enabled, roving],
  )

  const onFocusCapture = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      if (!roving) return
      const container = event.currentTarget
      const owner = resolveArrowNavigationOwner(container, itemSelector, event.target)
      if (owner === null) return
      lastStopRef.current = applyRovingTabIndex(collectArrowNavigationItems(container, itemSelector), owner)
    },
    [itemSelector, roving],
  )

  // Runs after every commit so newly mounted rows and group collapses keep a
  // single Tab entry without React owning the tabIndex prop. The roved item keeps
  // the stop only while it still owns focus; once focus left the list the active
  // (`aria-current`) item becomes the Tab entry again.
  useEffect(() => {
    if (!roving) return
    const container = containerRef.current
    if (container === null) return
    const last = lastStopRef.current
    const preferred = last !== null && last.ownerDocument.activeElement === last ? last : null
    lastStopRef.current = applyRovingTabIndex(collectArrowNavigationItems(container, itemSelector), preferred)
  })

  return { containerRef, onKeyDown, onFocusCapture }
}
