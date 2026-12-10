import { useCallback, useEffect, useRef, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { isImeComposingEvent } from './primitive-helpers.js'

export type ArrowItemNavigationOrientation = 'vertical' | 'horizontal' | 'grid'

export interface UseArrowItemNavigationOptions {
  /**
   * CSS selector matching the focusable items inside the container. Arrow keys
   * only act when the event target is inside a matching item (or a row action
   * matched by `rowSelector` + `rowActionSelector`), so unrelated sibling
   * controls keep their own key handling.
   */
  itemSelector: string
  /**
   * `'vertical'`: ArrowUp / ArrowDown walk the items in DOM order (lists).
   * `'horizontal'`: ArrowLeft / ArrowRight walk the items in DOM order (toolbars).
   * `'grid'`: all four arrows move to the spatially nearest item (card grids).
   * Home / End jump to the first / last item in all modes.
   */
  orientation: ArrowItemNavigationOrientation
  /** Set `false` to leave arrow keys and tabIndex untouched. */
  enabled?: boolean
  /**
   * Roving tabindex (WAI-ARIA composite pattern): exactly one item stays in the
   * Tab order (`tabIndex=0`, following focus; initially the `[aria-current="page"]`,
   * `[aria-selected="true"]`, or `[aria-pressed="true"]` item, else the first)
   * while the others drop to `-1`, so Tab enters the composite at the active row
   * and leaves it right after. Keep roved items' `tabIndex` prop undefined so React
   * never fights the imperative value.
   */
  roving?: boolean
  /**
   * Optional CSS selector matching each composite row/card container that pairs
   * a primary item (`itemSelector`) with trailing actions (`rowActionSelector`).
   */
  rowSelector?: string
  /**
   * Optional CSS selector matching trailing action controls inside a row/card.
   * When paired with `rowSelector`:
   * - `ArrowRight` from the primary row trigger enters the first trailing action
   *   (and continues right across trailing actions);
   * - `ArrowLeft` walks back across trailing actions to the primary row trigger;
   * - `ArrowUp`/`ArrowDown` moves to the adjacent row's primary trigger;
   * - In `roving` mode, trailing actions on rows with a primary trigger drop to `tabIndex=-1`.
   */
  rowActionSelector?: string
}

export interface UseArrowItemNavigationResult<T extends HTMLElement = HTMLDivElement> {
  /** Attach to the container element (required for `roving`). */
  containerRef: RefObject<T | null>
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
  /** Attach to the container element (required for `roving`): keeps the tab stop on the focused item. */
  onFocusCapture: (event: ReactFocusEvent<HTMLElement>) => void
}

const MODIFIER_KEYS = ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const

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

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    const type = target.type.toLowerCase()
    return type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit' && type !== 'reset'
  }
  return false
}

function isElementNavigable(element: HTMLElement, boundary: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
  if ((element as HTMLButtonElement).disabled === true || element.getAttribute('aria-disabled') === 'true') {
    return false
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    let cur: HTMLElement | null = element
    while (cur !== null) {
      const style = window.getComputedStyle(cur)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return false
      }
      if (cur === boundary) break
      cur = cur.parentElement
    }
  }
  return true
}

/** Collect the navigable items under a container in DOM order, skipping inert / hidden / invisible / disabled nodes. */
export function collectArrowNavigationItems(container: HTMLElement, itemSelector: string): HTMLElement[] {
  const items: HTMLElement[] = []
  for (const element of Array.from(container.querySelectorAll<HTMLElement>(itemSelector))) {
    if (!isElementNavigable(element, container)) continue
    items.push(element)
  }
  return items
}

function collectRowActions(
  row: HTMLElement,
  container: HTMLElement,
  rowActionSelector: string,
  primaryTrigger: HTMLElement | null,
): HTMLElement[] {
  const actions: HTMLElement[] = []
  for (const element of Array.from(row.querySelectorAll<HTMLElement>(rowActionSelector))) {
    if (element === primaryTrigger) continue
    if (primaryTrigger !== null && primaryTrigger.contains(element)) continue
    if (!isElementNavigable(element, container)) continue
    actions.push(element)
  }
  return actions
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

interface RowActionOwner {
  row: HTMLElement
  action: HTMLElement
  primaryTrigger: HTMLElement
  actions: HTMLElement[]
  actionIndex: number
}

function resolveRowActionOwner(
  container: HTMLElement,
  itemSelector: string,
  rowSelector: string,
  rowActionSelector: string,
  target: EventTarget | null,
): RowActionOwner | null {
  if (!(target instanceof Element)) return null
  const action = target.closest<HTMLElement>(rowActionSelector)
  if (action === null || !container.contains(action)) return null
  const row = action.closest<HTMLElement>(rowSelector)
  if (row === null || !container.contains(row)) return null
  const primaryTrigger = collectArrowNavigationItems(row, itemSelector)[0] ?? null
  if (primaryTrigger === null) return null
  const actions = collectRowActions(row, container, rowActionSelector, primaryTrigger)
  const actionIndex = actions.indexOf(action)
  if (actionIndex < 0) return null
  return { row, action, primaryTrigger, actions, actionIndex }
}

function demoteRovingRowActions(
  container: HTMLElement,
  itemSelector: string,
  rowSelector: string,
  rowActionSelector: string,
): void {
  for (const row of Array.from(container.querySelectorAll<HTMLElement>(rowSelector))) {
    const primaryTrigger = collectArrowNavigationItems(row, itemSelector)[0] ?? null
    // Only demote trailing actions when the row actually has a navigable primary trigger;
    // static rows keep their action buttons in normal Tab order.
    if (primaryTrigger === null) continue
    const actions = collectRowActions(row, container, rowActionSelector, primaryTrigger)
    for (const action of actions) {
      if (action.tabIndex !== -1) action.tabIndex = -1
    }
  }
}

/**
 * Normalize the roving tab stop: keep `preferred` (the focused item) when it is
 * still navigable, else the `aria-current="page"`, `aria-selected="true"`, or
 * `aria-pressed="true"` item, else the item that already owns `tabIndex=0`, else
 * the first one; every other item drops to `-1`. Returns the tab-stop item.
 */
export function applyRovingTabIndex(
  items: ReadonlyArray<HTMLElement>,
  preferred?: HTMLElement | null,
): HTMLElement | null {
  if (items.length === 0) return null
  const candidates = [
    preferred ?? null,
    items.find((item) => {
      const current = item.getAttribute('aria-current')
      return current === 'page' || current === 'true'
    }) ?? null,
    items.find((item) => item.getAttribute('aria-selected') === 'true') ?? null,
    items.find((item) => item.getAttribute('aria-pressed') === 'true') ?? null,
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
 * the tabbable items of a roster list, horizontal toolbar, or card grid.
 * Modifier chords and IME composition are ignored so host shortcuts stay free.
 * With `roving`, the container owns a WAI-ARIA roving tab stop (one Tab entry
 * per composite) and optionally roves into trailing row actions via ArrowRight/Left.
 */
export function useArrowItemNavigation<T extends HTMLElement = HTMLDivElement>(
  options: UseArrowItemNavigationOptions,
): UseArrowItemNavigationResult<T> {
  const {
    itemSelector,
    orientation,
    enabled = true,
    roving = false,
    rowSelector,
    rowActionSelector,
  } = options
  const containerRef = useRef<T | null>(null)
  // The item that last owned the roving tab stop; survives re-renders so a newly
  // mounted row (default tabIndex 0) never steals the Tab entry.
  const lastStopRef = useRef<HTMLElement | null>(null)

  const hasRowActions = rowSelector !== undefined && rowActionSelector !== undefined

  const syncRoving = useCallback(
    (container: HTMLElement, items: ReadonlyArray<HTMLElement>, preferred?: HTMLElement | null) => {
      lastStopRef.current = applyRovingTabIndex(items, preferred)
      if (hasRowActions) {
        demoteRovingRowActions(container, itemSelector, rowSelector, rowActionSelector)
      }
    },
    [hasRowActions, itemSelector, rowSelector, rowActionSelector],
  )

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!enabled) return
      if (event.defaultPrevented || isImeComposingEvent(event)) return
      if (MODIFIER_KEYS.some((key) => event[key])) return
      const key = event.key
      const isVerticalKey = key === 'ArrowDown' || key === 'ArrowUp'
      const isHorizontalKey = key === 'ArrowLeft' || key === 'ArrowRight'
      const isJumpKey = key === 'Home' || key === 'End'

      const allowsVertical = orientation === 'vertical' || orientation === 'grid'
      const allowsHorizontal =
        orientation === 'horizontal' || orientation === 'grid' || (orientation === 'vertical' && hasRowActions)

      if (!isJumpKey && !(allowsVertical && isVerticalKey) && !(allowsHorizontal && isHorizontalKey)) {
        return
      }

      const container = event.currentTarget
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return

      const current = resolveArrowNavigationOwner(container, itemSelector, event.target)
      if (current !== null) {
        if (key === 'ArrowRight' && hasRowActions && (orientation === 'vertical' || orientation === 'grid')) {
          const row = current.closest<HTMLElement>(rowSelector)
          if (row !== null && container.contains(row)) {
            const rowActions = collectRowActions(row, container, rowActionSelector, current)
            if (rowActions.length > 0) {
              event.preventDefault()
              if (roving) syncRoving(container, items, current)
              rowActions[0]!.focus()
              return
            }
          }
          if (orientation === 'vertical') return
        }
        if (key === 'ArrowLeft' && orientation === 'vertical') return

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
          const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1
          next = items[items.indexOf(current) + step] ?? null
        }
        if (next === null || next === current) return
        event.preventDefault()
        if (roving) syncRoving(container, items, next)
        next.focus()
        return
      }

      // Secondary: focus is inside a trailing row action matched by `rowSelector` + `rowActionSelector`.
      if (!hasRowActions) return
      if (isTextEditableTarget(event.target)) return
      const actionOwner = resolveRowActionOwner(
        container,
        itemSelector,
        rowSelector,
        rowActionSelector,
        event.target,
      )
      if (actionOwner === null) return

      if (key === 'ArrowRight') {
        const nextAction = actionOwner.actions[actionOwner.actionIndex + 1]
        if (nextAction !== undefined) {
          event.preventDefault()
          if (roving) syncRoving(container, items, actionOwner.primaryTrigger)
          nextAction.focus()
          return
        }
        if (orientation === 'grid') {
          const nextCard = resolveGridNavigationNeighbor(
            items.map(measure),
            measure(actionOwner.primaryTrigger),
            'ArrowRight',
          )
          if (nextCard !== null && nextCard !== actionOwner.primaryTrigger) {
            event.preventDefault()
            if (roving) syncRoving(container, items, nextCard)
            nextCard.focus()
          }
        }
        return
      }

      if (key === 'ArrowLeft') {
        event.preventDefault()
        const prevAction = actionOwner.actions[actionOwner.actionIndex - 1]
        if (roving) syncRoving(container, items, actionOwner.primaryTrigger)
        ;(prevAction ?? actionOwner.primaryTrigger).focus()
        return
      }

      if (isJumpKey) {
        const next = key === 'Home' ? (items[0] ?? null) : (items[items.length - 1] ?? null)
        if (next === null) return
        event.preventDefault()
        if (roving) syncRoving(container, items, next)
        next.focus()
        return
      }

      if (isVerticalKey && (orientation === 'vertical' || orientation === 'grid')) {
        let next: HTMLElement | null = null
        if (orientation === 'grid') {
          next = resolveGridNavigationNeighbor(
            items.map(measure),
            measure(actionOwner.primaryTrigger),
            key as 'ArrowUp' | 'ArrowDown',
          )
        } else {
          const step = key === 'ArrowDown' ? 1 : -1
          next = items[items.indexOf(actionOwner.primaryTrigger) + step] ?? null
        }
        if (next === null || next === actionOwner.primaryTrigger) return
        event.preventDefault()
        if (roving) syncRoving(container, items, next)
        next.focus()
      }
    },
    [enabled, orientation, hasRowActions, itemSelector, rowSelector, rowActionSelector, roving, syncRoving],
  )

  const onFocusCapture = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      if (!roving || !enabled) return
      const container = event.currentTarget
      const items = collectArrowNavigationItems(container, itemSelector)
      if (items.length === 0) return
      const owner = resolveArrowNavigationOwner(container, itemSelector, event.target)
      if (owner !== null) {
        syncRoving(container, items, owner)
        return
      }
      if (hasRowActions) {
        const actionOwner = resolveRowActionOwner(
          container,
          itemSelector,
          rowSelector,
          rowActionSelector,
          event.target,
        )
        if (actionOwner !== null) {
          syncRoving(container, items, actionOwner.primaryTrigger)
        }
      }
    },
    [roving, enabled, itemSelector, hasRowActions, rowSelector, rowActionSelector, syncRoving],
  )

  // Runs after every commit so newly mounted rows and group collapses keep a
  // single Tab entry without React owning the tabIndex prop. The roved item keeps
  // the stop while focus lives on it (or one of its row actions); once focus leaves
  // the composite, the active (`aria-current` / `aria-selected` / `aria-pressed`)
  // item becomes the Tab entry again.
  useEffect(() => {
    if (!roving || !enabled) return
    const container = containerRef.current
    if (container === null) return
    const items = collectArrowNavigationItems(container, itemSelector)
    if (items.length === 0) return
    const last = lastStopRef.current
    const active = container.ownerDocument.activeElement
    let preferred: HTMLElement | null = null
    if (last !== null && active === last) {
      preferred = last
    } else if (hasRowActions && active instanceof Element && container.contains(active)) {
      const actionOwner = resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, active)
      if (actionOwner !== null) preferred = actionOwner.primaryTrigger
    }
    syncRoving(container, items, preferred)
  })

  return { containerRef, onKeyDown, onFocusCapture }
}
