/**
 * Consolidated pure helper hooks, contexts, and shared model types for `@helmx/ui` primitives.
 * Kept in a standalone `.ts` module so `.tsx` component files only export React components
 * and TS types (Fast Refresh contract).
 */
import * as React from 'react'
import {
  createContext,
  useCallback,
  useId,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { mergeAriaDescribedBy, useFieldContext } from './field-context.js'

// ---- Overlay z-index stacking (Dialog / AlertDialog / DetailDrawer / Portals) ----

export interface OverlayLayer {
  overlayZIndex: number
  contentZIndex: number
}

export const OverlayLayerContext = React.createContext<OverlayLayer | null>(null)

const overlayStack = new Set<symbol>()
const overlayStackListeners = new Set<() => void>()

export function subscribeOverlayStack(listener: () => void): () => void {
  overlayStackListeners.add(listener)
  return () => {
    overlayStackListeners.delete(listener)
  }
}

/** Returns the number of currently open Dialog / AlertDialog / DetailDrawer overlays. */
export function getOpenOverlayCount(): number {
  return overlayStack.size
}

const getHasOpenOverlaySnapshot = (): boolean => overlayStack.size > 0
const getHasOpenOverlayServerSnapshot = (): boolean => false

/** React hook returning true whenever at least one Dialog / AlertDialog / DetailDrawer overlay is open. */
export function useHasOpenOverlay(): boolean {
  return React.useSyncExternalStore(
    subscribeOverlayStack,
    getHasOpenOverlaySnapshot,
    getHasOpenOverlayServerSnapshot,
  )
}

function notifyOverlayStack(): void {
  for (const listener of overlayStackListeners) listener()
}

/**
 * Global overlay stack shared by all Dialog / AlertDialog components.
 * Each open overlay occupies 100 z-index levels, splitting one more level
 * between its inner content and its own backdrop.
 */
export function useOverlayLayer(open: boolean): OverlayLayer | null {
  const [id] = React.useState(() => Symbol('overlay-layer'))
  const subscribe = React.useCallback((listener: () => void) => subscribeOverlayStack(listener), [])
  const getSnapshot = React.useCallback(() => [...overlayStack].indexOf(id), [id])
  const getServerSnapshot = React.useCallback(() => -1, [])
  const index = React.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    overlayStack.add(id)
    notifyOverlayStack()
    return () => {
      overlayStack.delete(id)
      notifyOverlayStack()
    }
  }, [id, open])

  const base = 1000 + Math.max(index, 0) * 100
  return open ? { overlayZIndex: base, contentZIndex: base + 1 } : null
}

/** Keeps menus, dropdowns and bubbles rendered through Portals inside an overlay above the current overlay layer. */
export function useOverlayChildStyle(style?: React.CSSProperties): React.CSSProperties | undefined {
  const layer = React.useContext(OverlayLayerContext)
  if (layer === null) return style
  return { ...style, zIndex: layer.contentZIndex + 1 }
}

// ---- Radix dialog focus restoration ----

export interface DialogFocusReturnOptions {
  /** Consumer open-focus override; when omitted the container is focused (only if `focusContainerOnOpen`). */
  onOpenAutoFocus?: (event: Event) => void
  /** Consumer close-focus override; when it prevents default the previous element is not restored. */
  onCloseAutoFocus?: (event: Event) => void
  /** Whether the default open focus targets the container (modal surfaces) instead of the first tabbable. */
  focusContainerOnOpen: boolean
  /** Container focused by the default open behavior. */
  contentRef: React.RefObject<HTMLElement | null>
}

export interface DialogFocusReturnHandlers {
  onOpenAutoFocus: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
}

function readActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body ? active : null
}

export function useDialogFocusReturn(options: DialogFocusReturnOptions): DialogFocusReturnHandlers {
  const { onOpenAutoFocus, onCloseAutoFocus, focusContainerOnOpen, contentRef } = options
  const previouslyFocusedRef = useRef<HTMLElement | null>(null)

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      previouslyFocusedRef.current = readActiveElement()
      if (onOpenAutoFocus !== undefined) {
        onOpenAutoFocus(event)
        return
      }
      event.preventDefault()
      if (focusContainerOnOpen) contentRef.current?.focus({ preventScroll: true })
    },
    [onOpenAutoFocus, focusContainerOnOpen, contentRef],
  )

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      if (onCloseAutoFocus !== undefined) onCloseAutoFocus(event)
      if (event.defaultPrevented) return
      const previous = previouslyFocusedRef.current
      if (previous === null || !previous.isConnected) return
      event.preventDefault()
      previous.focus({ preventScroll: true })
    },
    [onCloseAutoFocus],
  )

  return { onOpenAutoFocus: handleOpenAutoFocus, onCloseAutoFocus: handleCloseAutoFocus }
}

// ---- Interactive clickable-surface guard (SelectCard / ListRow) ----

export const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [contenteditable=""], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="option"], [role="tab"], [role="slider"], [role="menuitem"], [role="link"]'

export function hasSelectionInside(container: HTMLElement): boolean {
  if (typeof window === 'undefined') return false
  const selection = window.getSelection?.()
  if (selection === null || selection === undefined || selection.isCollapsed === true) return false
  if (selection.toString().length === 0) return false
  const { anchorNode, focusNode } = selection
  if (anchorNode !== null && container.contains(anchorNode)) return true
  if (focusNode !== null && container.contains(focusNode)) return true
  if (typeof selection.rangeCount === 'number' && selection.rangeCount > 0) {
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i)
      if (container.contains(range.commonAncestorContainer)) return true
    }
  }
  return false
}

/**
 * Returns true when a pointer click on a card/row container surface should
 * invoke `onSelect` (ignoring prevented events, text selections, and clicks
 * targeting any nested interactive control).
 */
export function shouldTriggerSurfaceClick(event: React.MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented) return false
  if (hasSelectionInside(event.currentTarget)) return false
  const target = event.target
  if (target instanceof Element) {
    const interactive = target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
    if (interactive !== null && event.currentTarget.contains(interactive)) {
      return false
    }
  }
  return true
}

// ---- ScreenToolbar context ----

/**
 * Internal React context signaling that a descendant SearchBox sits inside a
 * ScreenToolbar so primary/plugin screens get `Esc` clear/blur automatically.
 */
export const ScreenToolbarContext = createContext(false)

// ---- Toggle control hook (Switch / Checkbox) ----

export interface ToggleControlOptions {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  invalid?: boolean
  required?: boolean
  label?: ReactNode
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
}

export interface ToggleControl {
  /** True when the control renders its own `<label htmlFor>` next to the button. */
  hasOwnLabel: boolean
  controlId: string
  ariaLabel: string | undefined
  ariaInvalid: true | undefined
  ariaRequired: boolean | undefined
  ariaDescribedBy: string | undefined
  onClick: () => void
  onKeyDown: (event: KeyboardEvent) => void
}

export function useToggleControl(options: ToggleControlOptions): ToggleControl {
  const { checked, onChange, disabled = false, invalid, required, label, id } = options
  const generatedId = useId()
  const field = useFieldContext()
  const hasOwnLabel = label !== undefined && label !== null && label !== ''
  const controlId = id ?? (hasOwnLabel ? generatedId : (field?.controlId ?? generatedId))

  const toggle = (): void => {
    if (!disabled) onChange(!checked)
  }

  return {
    hasOwnLabel,
    controlId,
    ariaLabel: options['aria-label'] ?? (typeof label === 'string' ? label : undefined),
    ariaInvalid: (invalid ?? field?.invalid ?? false) ? true : undefined,
    ariaRequired: required ?? (field?.required === true ? true : undefined),
    ariaDescribedBy: mergeAriaDescribedBy(options['aria-describedby'], field?.describedBy),
    onClick: toggle,
    onKeyDown: (event) => {
      if (disabled) return
      if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault()
        onChange(!checked)
      }
    },
  }
}

// ---- Shared Tabs & Select model types ----

export type TabsVariant = 'underline' | 'segmented' | 'pills'
export type TabsSize = 'sm' | 'md'

export interface SegmentedControlItem<T extends string = string> {
  value: T
  label: React.ReactNode
  disabled?: boolean
  title?: string
  ariaLabel?: string
  badge?: React.ReactNode
  icon?: React.ReactNode
  className?: string
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
}

export interface SegmentedControlProps<T extends string = string> {
  value?: T
  defaultValue?: T
  onValueChange?: (value: T) => void
  items: ReadonlyArray<SegmentedControlItem<T>>
  size?: TabsSize
  disabled?: boolean
  className?: string
  rootClassName?: string
  style?: React.CSSProperties
  'aria-label'?: string
  name?: string
}

export interface TabsContextValue {
  value?: string
  onValueChange?: (value: string) => void
  variant: TabsVariant
  size?: TabsSize
}

export interface SelectOption<T extends string = string> {
  value: T
  label: ReactNode
  description?: string
  icon?: string
  disabled?: boolean
  meta?: ReactNode
}

export interface SelectChangeEvent<T extends string = string> {
  target: {
    value: T
    name?: string
  }
}

export interface MultiSelectChangeEvent<T extends string = string> {
  target: {
    value: T[]
    name?: string
  }
}
