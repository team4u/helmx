import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import { hasSelectionInside } from './primitive-helpers.js'

export interface ContextMenuPoint {
  x: number
  y: number
}

export interface ContextMenuGuardEventLike {
  defaultPrevented?: boolean
  shiftKey?: boolean
  button?: number
  clientX: number
  clientY: number
  target: EventTarget | null
  currentTarget: HTMLElement | null
  preventDefault: () => void
  stopPropagation: () => void
}

export interface ResolveContextMenuPointOptions {
  keyboardAnchorSelector?: string
  keyboardAnchorElement?: HTMLElement | null
  shouldIgnoreTarget?: (target: EventTarget | null, currentTarget: HTMLElement | null) => boolean
  disabled?: boolean
}

export interface ContextMenuItemTriggerOptions {
  disabled?: boolean
  returnFocusElement?: HTMLElement | null
  keyboardAnchorElement?: HTMLElement | null
}

export interface ContextMenuTriggerState<T = true> {
  point: ContextMenuPoint
  target: T
  returnFocusElement: HTMLElement | null
  containerElement: HTMLElement | null
}

export interface UseContextMenuTriggerOptions {
  returnFocusSelector?: string
  keyboardAnchorSelector?: string
  returnFocusRef?: RefObject<HTMLElement | null>
  shouldIgnoreTarget?: (target: EventTarget | null, currentTarget: HTMLElement | null) => boolean
  disabled?: boolean
  onOpen?: () => void
}

export interface ContextMenuSurfaceTriggerProps {
  'data-context-menu-open'?: 'true'
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
}

export interface PointDropdownMenuBindingProps {
  point: ContextMenuPoint | null
  onClose: () => void
  returnFocusTarget: HTMLElement | null
  returnFocusContainer: HTMLElement | null
}

export interface UseContextMenuTriggerResult<T = true> {
  open: boolean
  point: ContextMenuPoint | null
  target: T | null
  state: ContextMenuTriggerState<T> | null
  close: () => void
  isOpenFor: (target: T) => boolean
  openFor: (target: T, event: ReactMouseEvent<HTMLElement>, itemOptions?: ContextMenuItemTriggerOptions) => boolean
  triggerProps: ContextMenuSurfaceTriggerProps
  getTriggerProps: (target: T, itemOptions?: ContextMenuItemTriggerOptions) => ContextMenuSurfaceTriggerProps
  menuProps: PointDropdownMenuBindingProps
}

const PRIMARY_FOCUS_FALLBACK_SELECTOR =
  'button:not([disabled]), a[href], [role="tab"]:not([disabled]), [tabindex]:not([tabindex="-1"])'

function resolveElementFromTarget(target: EventTarget | null): Element | null {
  if (target === null) return null
  if (typeof Element !== 'undefined' && target instanceof Element) return target
  if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement
  return null
}

export function isEditableContextMenuTarget(target: EventTarget | null): boolean {
  const el = resolveElementFromTarget(target)
  if (el === null) return false
  if (el.closest('input, textarea') !== null) return true
  const host = el.closest('[contenteditable]')
  if (host !== null) return host.getAttribute('contenteditable') !== 'false'
  return (el as Partial<HTMLElement>).isContentEditable === true
}

export function isKeyboardContextMenuEvent(event: Pick<ContextMenuGuardEventLike, 'clientX' | 'clientY' | 'button'>): boolean {
  return event.clientX === 0 && event.clientY === 0 && event.button !== 2
}

export function shouldBypassContextMenu(
  event: Pick<ContextMenuGuardEventLike, 'defaultPrevented' | 'shiftKey' | 'button' | 'clientX' | 'clientY' | 'target' | 'currentTarget'>,
  options?: Pick<ResolveContextMenuPointOptions, 'disabled' | 'shouldIgnoreTarget'>,
): boolean {
  if (options?.disabled === true || event.defaultPrevented === true) return true
  if (event.currentTarget !== null && typeof Node !== 'undefined' && event.target instanceof Node && !event.currentTarget.contains(event.target)) {
    return true
  }
  if (event.shiftKey === true && !isKeyboardContextMenuEvent(event)) return true
  if (isEditableContextMenuTarget(event.target)) return true
  if (event.currentTarget !== null && hasSelectionInside(event.currentTarget)) return true
  return options?.shouldIgnoreTarget?.(event.target, event.currentTarget) === true
}

export function resolveKeyboardContextMenuPoint(anchor: HTMLElement | null): ContextMenuPoint | null {
  if (anchor === null || typeof anchor.getBoundingClientRect !== 'function') return null
  const r = anchor.getBoundingClientRect()
  return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.bottom)) }
}

export function resolveContextMenuPoint(event: ContextMenuGuardEventLike, options?: ResolveContextMenuPointOptions): ContextMenuPoint | null {
  if (shouldBypassContextMenu(event, options)) return null
  let point: ContextMenuPoint | null
  if (isKeyboardContextMenuEvent(event)) {
    const targetEl =
      typeof HTMLElement !== 'undefined' &&
      event.target instanceof HTMLElement &&
      (event.currentTarget === null || event.currentTarget.contains(event.target))
        ? event.target
        : null
    const selectorEl =
      options?.keyboardAnchorSelector !== undefined && event.currentTarget !== null
        ? event.currentTarget.querySelector<HTMLElement>(options.keyboardAnchorSelector)
        : null
    point = resolveKeyboardContextMenuPoint(options?.keyboardAnchorElement ?? selectorEl ?? targetEl ?? event.currentTarget)
    if (point === null) return null
  } else {
    point = { x: event.clientX, y: event.clientY }
  }
  event.preventDefault()
  event.stopPropagation()
  return point
}

function resolveReturnFocusElement(
  currentTarget: HTMLElement | null,
  target: EventTarget | null,
  opts: { returnFocusRef?: RefObject<HTMLElement | null>; returnFocusElement?: HTMLElement | null; returnFocusSelector?: string },
): HTMLElement | null {
  if (opts.returnFocusElement != null) return opts.returnFocusElement
  if (opts.returnFocusRef?.current != null) return opts.returnFocusRef.current
  if (currentTarget !== null && opts.returnFocusSelector !== undefined) {
    const matched = currentTarget.querySelector<HTMLElement>(opts.returnFocusSelector)
    if (matched !== null) return matched
  }
  const targetEl = resolveElementFromTarget(target)
  if (targetEl !== null && currentTarget !== null) {
    const interactive = targetEl.closest<HTMLElement>(PRIMARY_FOCUS_FALLBACK_SELECTOR)
    if (interactive !== null && currentTarget.contains(interactive)) return interactive
  }
  if (currentTarget !== null) {
    return currentTarget.querySelector<HTMLElement>(PRIMARY_FOCUS_FALLBACK_SELECTOR) ?? (currentTarget.tabIndex >= 0 ? currentTarget : null)
  }
  return null
}

export function useContextMenuTrigger<T = true>(options?: UseContextMenuTriggerOptions): UseContextMenuTriggerResult<T> {
  const [state, setState] = useState<ContextMenuTriggerState<T> | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options
  const disabled = options?.disabled === true

  useEffect(() => { if (disabled) setState(null) }, [disabled])

  const close = useCallback(() => setState(null), [])

  const openFor = useCallback((target: T, event: ReactMouseEvent<HTMLElement>, itemOptions?: ContextMenuItemTriggerOptions): boolean => {
    const opts = optionsRef.current
    const point = resolveContextMenuPoint(event, {
      disabled: opts?.disabled === true || itemOptions?.disabled === true,
      shouldIgnoreTarget: opts?.shouldIgnoreTarget,
      keyboardAnchorSelector: opts?.keyboardAnchorSelector ?? opts?.returnFocusSelector,
      keyboardAnchorElement: itemOptions?.keyboardAnchorElement,
    })
    if (point === null) return false
    const returnFocusElement = resolveReturnFocusElement(event.currentTarget, event.target, {
      returnFocusRef: opts?.returnFocusRef,
      returnFocusElement: itemOptions?.returnFocusElement,
      returnFocusSelector: opts?.returnFocusSelector,
    })
    opts?.onOpen?.()
    setState({ point, target, returnFocusElement, containerElement: event.currentTarget })
    return true
  }, [])

  const handleSingle = useCallback((event: ReactMouseEvent<HTMLElement>) => { openFor(true as T, event) }, [openFor])
  const isOpenFor = useCallback((target: T) => state !== null && Object.is(state.target, target), [state])
  const getTriggerProps = useCallback(
    (target: T, itemOptions?: ContextMenuItemTriggerOptions): ContextMenuSurfaceTriggerProps => ({
      'data-context-menu-open': state !== null && Object.is(state.target, target) ? 'true' : undefined,
      onContextMenu: (event) => { openFor(target, event, itemOptions) },
    }),
    [state, openFor],
  )
  const triggerProps = useMemo<ContextMenuSurfaceTriggerProps>(
    () => ({ 'data-context-menu-open': state !== null ? 'true' : undefined, onContextMenu: handleSingle }),
    [state, handleSingle],
  )
  const menuProps = useMemo<PointDropdownMenuBindingProps>(
    () => ({
      point: state?.point ?? null,
      onClose: close,
      returnFocusTarget: state?.returnFocusElement ?? null,
      returnFocusContainer: state?.containerElement ?? null,
    }),
    [state, close],
  )

  return { open: state !== null, point: state?.point ?? null, target: state ? state.target : null, state, close, isOpenFor, openFor, triggerProps, getTriggerProps, menuProps }
}
