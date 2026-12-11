/**
 * Shared coordinate context-menu guardrails and state hook (`@helmx/ui`).
 *
 * Kept in a standalone `.ts` module so `.tsx` component files only export React
 * components and TS types (Fast Refresh contract).
 *
 * Built-in guardrails:
 * 1. Native menu passthrough inside `<input>`, `<textarea>`, and `[contenteditable]`;
 * 2. Native menu passthrough when a non-empty `window.getSelection()` intersects the target container;
 * 3. Native menu escape hatch on pointer `Shift + Right-click` (while still supporting keyboard `Shift+F10`);
 * 4. Keyboard `ContextMenu` / `Shift+F10` (`clientX === 0 && clientY === 0`) anchor fallback via
 *    `getBoundingClientRect()` (bottom-left of the resolved anchor element) instead of `(0, 0)`;
 * 5. Calls `preventDefault()` + `stopPropagation()` when taking over (prevents nested tree rows
 *    from bubbling to parent menus), ignores React synthetic events bubbling out of portalled
 *    overlays (`!currentTarget.contains(target)`), and stamps `data-context-menu-open="true"` on the active surface.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react'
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
  /**
   * Optional selector (e.g. `'button[role="tab"]'`, `'.nav-open'`) queried inside
   * `event.currentTarget` to anchor keyboard-triggered `ContextMenu` / `Shift+F10` menus.
   */
  keyboardAnchorSelector?: string
  /** Explicit element to anchor keyboard-triggered `ContextMenu` / `Shift+F10` menus. */
  keyboardAnchorElement?: HTMLElement | null
  /** Optional predicate to bypass interception on specific nested targets. */
  shouldIgnoreTarget?: (target: EventTarget | null, currentTarget: HTMLElement | null) => boolean
  /** Disable interception entirely (e.g. while dragging/reordering or in batch-selection mode). */
  disabled?: boolean
}

export interface ContextMenuItemTriggerOptions {
  /** Disable interception for this specific item (e.g. when it has zero renderable menu items). */
  disabled?: boolean
  /** Optional per-item override for the focus return element. */
  returnFocusElement?: HTMLElement | null
  /** Optional per-item override for the keyboard anchor element. */
  keyboardAnchorElement?: HTMLElement | null
}

export interface ContextMenuTriggerState<T = true> {
  point: ContextMenuPoint
  target: T
  /** Primary trigger element captured when opening, used by `<PointDropdownMenu>` for focus restoration. */
  returnFocusElement: HTMLElement | null
  /** Surface container that intercepted `contextmenu`, used as fallback focus scope if the item unmounts. */
  containerElement: HTMLElement | null
}

export interface UseContextMenuTriggerOptions {
  /**
   * Selector queried within `event.currentTarget` for both close-focus restoration and
   * keyboard `ContextMenu`/`Shift+F10` anchor geometry (e.g. `'button[role="tab"]'`, `'.nav-open'`).
   */
  returnFocusSelector?: string
  /** Optional override selector specifically for keyboard `ContextMenu`/`Shift+F10` anchor geometry. */
  keyboardAnchorSelector?: string
  /** Explicit ref to restore focus to on close (takes precedence over `returnFocusSelector`). */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** Optional predicate to bypass interception on specific nested targets. */
  shouldIgnoreTarget?: (target: EventTarget | null, currentTarget: HTMLElement | null) => boolean
  /** Disable interception globally (e.g. during drag/reorder or batch-selection mode). Also closes any open menu. */
  disabled?: boolean
  /** Optional callback invoked right when a context menu opens (e.g. to close an open `...` button dropdown). */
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
  /** Whether a coordinate context menu is currently open. */
  open: boolean
  /** Current viewport anchor coordinates, or `null` when closed. */
  point: ContextMenuPoint | null
  /** Current target payload when open, or `null` when closed. */
  target: T | null
  /** Full captured state snapshot, or `null` when closed. */
  state: ContextMenuTriggerState<T> | null
  /** Close the coordinate context menu. */
  close: () => void
  /** Returns `true` when the context menu is currently open for `target`. */
  isOpenFor: (target: T) => boolean
  /** Programmatically handle a `contextmenu` event for `target`; returns `true` when intercepted. */
  openFor: (
    target: T,
    event: ReactMouseEvent<HTMLElement>,
    itemOptions?: ContextMenuItemTriggerOptions,
  ) => boolean
  /** Convenience props (`data-context-menu-open` + `onContextMenu`) for single-surface consumers. */
  triggerProps: ContextMenuSurfaceTriggerProps
  /** Props builder (`data-context-menu-open` + `onContextMenu`) for multi-item lists, trees, and tab strips. */
  getTriggerProps: (
    target: T,
    itemOptions?: ContextMenuItemTriggerOptions,
  ) => ContextMenuSurfaceTriggerProps
  /** Ready-to-spread props for `<PointDropdownMenu {...contextMenu.menuProps}>`. */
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

/**
 * Returns `true` when `target` is inside an editable control (`<input>`, `<textarea>`,
 * or `[contenteditable]` other than `"false"`), where the browser's native context menu
 * (Cut/Copy/Paste/Spellcheck) must remain accessible.
 */
export function isEditableContextMenuTarget(target: EventTarget | null): boolean {
  const element = resolveElementFromTarget(target)
  if (element === null) return false
  if (element.closest('input, textarea') !== null) return true
  const contentEditableHost = element.closest('[contenteditable]')
  if (contentEditableHost !== null) {
    return contentEditableHost.getAttribute('contenteditable') !== 'false'
  }
  return (element as Partial<HTMLElement>).isContentEditable === true
}

/**
 * Returns `true` when a `contextmenu` event originated from keyboard invocation
 * (`ContextMenu` key or `Shift+F10`), which browsers dispatch at `(0, 0)` with `button !== 2`.
 */
export function isKeyboardContextMenuEvent(
  event: Pick<ContextMenuGuardEventLike, 'clientX' | 'clientY' | 'button'>,
): boolean {
  return event.clientX === 0 && event.clientY === 0 && event.button !== 2
}

/**
 * Returns `true` when a `contextmenu` event should be passed through to the browser's
 * native menu (disabled, already prevented, React synthetic event bubbling from a portalled
 * overlay outside `currentTarget`, pointer `Shift+Right-click`, editable control, active text
 * selection inside the container, or custom `shouldIgnoreTarget` match).
 */
export function shouldBypassContextMenu(
  event: Pick<
    ContextMenuGuardEventLike,
    'defaultPrevented' | 'shiftKey' | 'button' | 'clientX' | 'clientY' | 'target' | 'currentTarget'
  >,
  options?: Pick<ResolveContextMenuPointOptions, 'disabled' | 'shouldIgnoreTarget'>,
): boolean {
  if (options?.disabled === true) return true
  if (event.defaultPrevented === true) return true
  if (
    event.currentTarget !== null &&
    typeof Node !== 'undefined' &&
    event.target instanceof Node &&
    !event.currentTarget.contains(event.target)
  ) {
    return true
  }
  if (event.shiftKey === true && !isKeyboardContextMenuEvent(event)) return true
  if (isEditableContextMenuTarget(event.target)) return true
  if (event.currentTarget !== null && hasSelectionInside(event.currentTarget)) return true
  if (options?.shouldIgnoreTarget?.(event.target, event.currentTarget) === true) return true
  return false
}

/**
 * Computes viewport anchor coordinates (bottom-left of `anchor`'s bounding box) for
 * keyboard-triggered `ContextMenu` / `Shift+F10` events that arrive with `(0, 0)`.
 */
export function resolveKeyboardContextMenuPoint(anchor: HTMLElement | null): ContextMenuPoint | null {
  if (anchor === null || typeof anchor.getBoundingClientRect !== 'function') return null
  const rect = anchor.getBoundingClientRect()
  return {
    x: Math.max(0, Math.round(rect.left)),
    y: Math.max(0, Math.round(rect.bottom)),
  }
}

/**
 * Applies all shared context-menu guardrails and resolves the viewport `(x, y)` point.
 *
 * - Returns `null` without calling `preventDefault()` or `stopPropagation()` when bypassed;
 * - When accepted, calls both `event.preventDefault()` and `event.stopPropagation()` and
 *   returns the pointer coordinates (or anchor rect bottom-left for keyboard `ContextMenu`/`Shift+F10`).
 */
export function resolveContextMenuPoint(
  event: ContextMenuGuardEventLike,
  options?: ResolveContextMenuPointOptions,
): ContextMenuPoint | null {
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
    const anchor = options?.keyboardAnchorElement ?? selectorEl ?? targetEl ?? event.currentTarget
    point = resolveKeyboardContextMenuPoint(anchor)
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
  options: {
    returnFocusRef?: RefObject<HTMLElement | null>
    returnFocusElement?: HTMLElement | null
    returnFocusSelector?: string
  },
): HTMLElement | null {
  if (options.returnFocusElement != null) return options.returnFocusElement
  if (options.returnFocusRef?.current != null) return options.returnFocusRef.current
  if (currentTarget !== null && options.returnFocusSelector !== undefined) {
    const matched = currentTarget.querySelector<HTMLElement>(options.returnFocusSelector)
    if (matched !== null) return matched
  }
  const targetElement = resolveElementFromTarget(target)
  if (targetElement !== null && currentTarget !== null) {
    const interactive = targetElement.closest<HTMLElement>(PRIMARY_FOCUS_FALLBACK_SELECTOR)
    if (interactive !== null && currentTarget.contains(interactive)) {
      return interactive
    }
  }
  if (currentTarget !== null) {
    const firstControl = currentTarget.querySelector<HTMLElement>(PRIMARY_FOCUS_FALLBACK_SELECTOR)
    if (firstControl !== null) return firstControl
    if (currentTarget.tabIndex >= 0) return currentTarget
  }
  return null
}

/**
 * Stateful hook pairing any single surface or multi-item list/tree/tab-strip with
 * `<PointDropdownMenu>` so left-click `...` buttons and right-click/keyboard context menus
 * share one menu JSX definition and one piece of UI state.
 */
export function useContextMenuTrigger<T = true>(
  options?: UseContextMenuTriggerOptions,
): UseContextMenuTriggerResult<T> {
  const [state, setState] = useState<ContextMenuTriggerState<T> | null>(null)
  const optionsRef = useRef(options)
  optionsRef.current = options

  const disabled = options?.disabled === true

  useEffect(() => {
    if (disabled) {
      setState(null)
    }
  }, [disabled])

  const close = useCallback(() => {
    setState(null)
  }, [])

  const openFor = useCallback(
    (
      target: T,
      event: ReactMouseEvent<HTMLElement>,
      itemOptions?: ContextMenuItemTriggerOptions,
    ): boolean => {
      const opts = optionsRef.current
      const isDisabled = opts?.disabled === true || itemOptions?.disabled === true
      const keyboardAnchorSelector = opts?.keyboardAnchorSelector ?? opts?.returnFocusSelector
      const point = resolveContextMenuPoint(event, {
        disabled: isDisabled,
        shouldIgnoreTarget: opts?.shouldIgnoreTarget,
        keyboardAnchorSelector,
        keyboardAnchorElement: itemOptions?.keyboardAnchorElement,
      })
      if (point === null) return false

      const returnFocusElement = resolveReturnFocusElement(event.currentTarget, event.target, {
        returnFocusRef: opts?.returnFocusRef,
        returnFocusElement: itemOptions?.returnFocusElement,
        returnFocusSelector: opts?.returnFocusSelector,
      })

      opts?.onOpen?.()
      setState({
        point,
        target,
        returnFocusElement,
        containerElement: event.currentTarget,
      })
      return true
    },
    [],
  )

  const handleSingleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      openFor(true as T, event)
    },
    [openFor],
  )

  const isOpenFor = useCallback(
    (target: T): boolean => state !== null && Object.is(state.target, target),
    [state],
  )

  const getTriggerProps = useCallback(
    (target: T, itemOptions?: ContextMenuItemTriggerOptions): ContextMenuSurfaceTriggerProps => ({
      'data-context-menu-open': state !== null && Object.is(state.target, target) ? 'true' : undefined,
      onContextMenu: (event) => {
        openFor(target, event, itemOptions)
      },
    }),
    [state, openFor],
  )

  const triggerProps = useMemo<ContextMenuSurfaceTriggerProps>(
    () => ({
      'data-context-menu-open': state !== null ? 'true' : undefined,
      onContextMenu: handleSingleContextMenu,
    }),
    [state, handleSingleContextMenu],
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

  return {
    open: state !== null,
    point: state?.point ?? null,
    target: state !== null ? state.target : null,
    state,
    close,
    isOpenFor,
    openFor,
    triggerProps,
    getTriggerProps,
    menuProps,
  }
}
