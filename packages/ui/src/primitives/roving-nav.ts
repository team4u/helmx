import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { isImeComposingEvent } from './primitive-helpers.js'

export interface UseListKeyboardNavKeyEvent {
  key: string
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
  loop?: boolean
  activeIndex?: number
  onActiveIndexChange?: (index: number) => void
  onSelect?: (index: number) => void
  isDisabled?: (index: number) => boolean
  enabled?: boolean
}

export interface UseListKeyboardNavResult {
  activeIndex: number
  setActiveIndex: (index: number) => void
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

export function useListKeyboardNav(options: UseListKeyboardNavOptions): UseListKeyboardNavResult {
  const {
    count,
    initialIndex = -1,
    loop = true,
    activeIndex: controlledActiveIndex,
    onActiveIndexChange,
    onSelect,
    isDisabled,
    enabled = true,
  } = options

  const isControlled = controlledActiveIndex !== undefined
  const resolvedInitial = clampNavIndex(initialIndex, count)
  const [internalIndex, setInternalIndex] = useState<number>(() => resolvedInitial)
  const effectiveActiveIndex = enabled ? clampNavIndex(isControlled ? controlledActiveIndex : internalIndex, count) : resolvedInitial

  const itemRefs = useRef<Array<HTMLElement | null>>([])
  const refCallbacks = useRef<Map<number, (node: HTMLElement | null) => void>>(new Map())
  const prevRef = useRef({ enabled, count })
  const latestRef = useRef({ enabled, count, loop, isControlled, activeIndex: effectiveActiveIndex, onActiveIndexChange, onSelect, isDisabled })
  latestRef.current = { enabled, count, loop, isControlled, activeIndex: effectiveActiveIndex, onActiveIndexChange, onSelect, isDisabled }

  useEffect(() => {
    const prev = prevRef.current
    prevRef.current = { enabled, count }
    if (!isControlled) {
      const target = enabled ? clampNavIndex(internalIndex, count) : resolvedInitial
      if (internalIndex !== target) setInternalIndex(target)
      return
    }
    const clamped = clampNavIndex(controlledActiveIndex, count)
    if (!enabled) {
      if ((prev.enabled || prev.count !== count) && controlledActiveIndex !== resolvedInitial) {
        latestRef.current.onActiveIndexChange?.(resolvedInitial)
      }
    } else if (controlledActiveIndex !== clamped) {
      latestRef.current.onActiveIndexChange?.(clamped)
    }
  }, [enabled, count, resolvedInitial, isControlled, internalIndex, controlledActiveIndex])

  useEffect(() => {
    if (enabled && effectiveActiveIndex >= 0) {
      itemRefs.current[effectiveActiveIndex]?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [enabled, effectiveActiveIndex])

  const setActiveIndex = useCallback((nextIndex: number) => {
    const { count: c, isControlled: ctrl, activeIndex: cur, onActiveIndexChange: onChange } = latestRef.current
    const clamped = clampNavIndex(nextIndex, c)
    if (!ctrl) setInternalIndex(clamped)
    if (clamped !== cur) onChange?.(clamped)
  }, [])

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
        if (next >= 0) setActiveIndex(next)
      }
    },
    [setActiveIndex],
  )

  const getItemRef = useCallback((index: number) => {
    let cb = refCallbacks.current.get(index)
    if (!cb) {
      cb = (node: HTMLElement | null) => { if (index >= 0) itemRefs.current[index] = node }
      refCallbacks.current.set(index, cb)
    }
    return cb
  }, [])

  return { activeIndex: effectiveActiveIndex, setActiveIndex, onKeyDown, getItemRef }
}

function isTextEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true
  if (target instanceof HTMLInputElement) {
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(target.type.toLowerCase())
  }
  return false
}

function isElementNavigable(element: HTMLElement, boundary: HTMLElement): boolean {
  if (element.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
  if ((element as HTMLButtonElement).disabled === true || element.getAttribute('aria-disabled') === 'true') return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (let cur: HTMLElement | null = element; cur !== null; cur = cur === boundary ? null : cur.parentElement) {
      const s = window.getComputedStyle(cur)
      if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
    }
  }
  return true
}

export function collectArrowNavigationItems(container: HTMLElement, itemSelector: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(itemSelector)).filter((el) => isElementNavigable(el, container))
}

function collectRowActions(
  row: HTMLElement,
  container: HTMLElement,
  rowActionSelector: string,
  primaryTrigger: HTMLElement | null,
): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>(rowActionSelector)).filter(
    (el) => el !== primaryTrigger && !(primaryTrigger !== null && primaryTrigger.contains(el)) && isElementNavigable(el, container),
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
  return actionIndex < 0 ? null : { row, action, primaryTrigger, actions, actionIndex }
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
      for (const row of Array.from(container.querySelectorAll<HTMLElement>(rowSelector))) {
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
      if (current !== null) {
        if (key === 'ArrowRight' && hasRowActions && (orientation === 'vertical' || orientation === 'grid')) {
          const row = current.closest<HTMLElement>(rowSelector)
          const rowActions = row !== null && container.contains(row) ? collectRowActions(row, container, rowActionSelector, current) : []
          if (rowActions.length > 0) {
            focusItem(event, container, items, rowActions[0]!, current)
            return
          }
          if (orientation === 'vertical') return
        }
        if (key === 'ArrowLeft' && orientation === 'vertical') return
        const next = resolveNextItem(items, current, key)
        if (next !== null && next !== current) focusItem(event, container, items, next)
        return
      }

      if (!hasRowActions || isTextEditableTarget(event.target)) return
      const actionOwner = resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, event.target)
      if (actionOwner === null) return

      if (key === 'ArrowRight') {
        const nextAction = actionOwner.actions[actionOwner.actionIndex + 1]
        if (nextAction !== undefined) {
          focusItem(event, container, items, nextAction, actionOwner.primaryTrigger)
        } else if (orientation === 'grid') {
          const nextCard = resolveNextItem(items, actionOwner.primaryTrigger, 'ArrowRight')
          if (nextCard !== null && nextCard !== actionOwner.primaryTrigger) focusItem(event, container, items, nextCard)
        }
      } else if (key === 'ArrowLeft') {
        focusItem(event, container, items, actionOwner.actions[actionOwner.actionIndex - 1] ?? actionOwner.primaryTrigger, actionOwner.primaryTrigger)
      } else if (isJumpKey || (isVerticalKey && allowsVertical)) {
        const next = resolveNextItem(items, actionOwner.primaryTrigger, key)
        if (next !== null && (isJumpKey || next !== actionOwner.primaryTrigger)) focusItem(event, container, items, next)
      }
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
    const items = collectArrowNavigationItems(container, itemSelector)
    if (items.length === 0) return
    const active = container.ownerDocument.activeElement
    let preferred: HTMLElement | null = lastStopRef.current !== null && active === lastStopRef.current ? lastStopRef.current : null
    if (preferred === null && hasRowActions && active instanceof Element && container.contains(active)) {
      preferred = resolveRowActionOwner(container, itemSelector, rowSelector, rowActionSelector, active)?.primaryTrigger ?? null
    }
    syncRoving(container, items, preferred)
  })

  return { containerRef, onKeyDown, onFocusCapture }
}
