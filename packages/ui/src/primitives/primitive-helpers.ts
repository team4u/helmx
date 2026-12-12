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

// ---- IME composition, DOM visibility & editable-target guards ----

export interface ImeComposingEventLike {
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}

export interface ImeComposingOptions {
  /** Whether legacy IME process `keyCode === 229` counts as composing (default `true`). */
  readonly blockProcessKeyCode?: boolean
}

/**
 * Returns true while an IME composition session is active (covering both standard
 * `isComposing` on native/React synthetic keyboard events and WebKit/Safari's legacy
 * `keyCode === 229`, unless `blockProcessKeyCode: false` is passed for modifier chords).
 */
export function isImeComposingEvent(
  event: ImeComposingEventLike | null | undefined,
  options?: ImeComposingOptions,
): boolean {
  if (event == null) return false
  if (event.isComposing === true || event.nativeEvent?.isComposing === true) return true
  if (options?.blockProcessKeyCode === false) return false
  return event.keyCode === 229 || event.nativeEvent?.keyCode === 229
}

export interface ElementVisibilityOptions {
  /** Stop walking ancestors when reaching `stopAt` (without inspecting `stopAt` itself). */
  readonly stopAt?: Element | null
  /** Treat `inert` ancestors as hidden (default `false`). */
  readonly checkInert?: boolean
  /** Treat `aria-hidden="true"` ancestors as hidden (default `false`). */
  readonly checkAriaHidden?: boolean
  /** Check computed `visibility === 'hidden' | 'collapse'` in addition to `display: none` (default `false`). */
  readonly checkVisibilityStyle?: boolean
}

/**
 * Whether an element is connected and not hidden via `hidden`, `display: none`
 * (covering React `<Activity mode="hidden">`), or optional `inert` / `aria-hidden` / `visibility`.
 */
export function isElementVisibleInDocument(
  el: Element | null | undefined,
  options?: ElementVisibilityOptions,
): boolean {
  if (el == null) return false
  const stopAt = options?.stopAt
  if (stopAt === undefined && !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  const checkInert = options?.checkInert === true
  const checkAriaHidden = options?.checkAriaHidden === true
  const checkVisibilityStyle = options?.checkVisibilityStyle === true
  let cur: Element | null = el
  while (cur !== null && cur !== stopAt) {
    const htmlCur = cur as Partial<HTMLElement>
    if (htmlCur.hidden === true || (typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden'))) {
      return false
    }
    if (
      checkInert &&
      (htmlCur.inert === true || (typeof cur.hasAttribute === 'function' && cur.hasAttribute('inert')))
    ) {
      return false
    }
    if (checkAriaHidden && typeof cur.getAttribute === 'function' && cur.getAttribute('aria-hidden') === 'true') {
      return false
    }
    if (htmlCur.style?.display === 'none') return false
    if (win != null && typeof win.getComputedStyle === 'function') {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none') return false
        if (
          checkVisibilityStyle &&
          (computed.visibility === 'hidden' || computed.visibility === 'collapse')
        ) {
          return false
        }
      } catch {
        /* ignore detached/foreign elements */
      }
    }
    cur = cur.parentElement
  }
  return true
}

export interface EditableTargetOptions {
  /** Treat `<select>` elements as editable targets (default `true`). */
  readonly includeSelect?: boolean
  /** Treat ARIA `[role="textbox"]` elements and descendants as editable targets (default `false`). */
  readonly includeRoleTextbox?: boolean
}

export function resolveElementFromEventTarget(target: EventTarget | null | undefined): Element | null {
  if (target == null) return null
  if (typeof Element !== 'undefined' && target instanceof Element) return target
  if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement
  return null
}

function isContentEditableElement(element: Element): boolean {
  let cur: Element | null = element
  while (cur !== null) {
    const attr = typeof cur.getAttribute === 'function' ? cur.getAttribute('contenteditable') : null
    if (attr !== null) {
      const normalized = attr.trim().toLowerCase()
      if (normalized === 'false') return false
      if (normalized === '' || normalized === 'true' || normalized === 'plaintext-only') return true
    }
    cur = cur.parentElement
  }
  return (element as Partial<HTMLElement>).isContentEditable === true
}

/**
 * Returns true when `target` is (or sits inside) an editable control (`<input>`, `<textarea>`,
 * optional `<select>`, optional `[role="textbox"]`, or an inherited/direct `contenteditable`
 * subtree respecting explicit `contenteditable="false"` opt-outs and `contenteditable="inherit"`).
 */
export function isEditableTarget(
  target: EventTarget | null | undefined,
  options?: EditableTargetOptions,
): boolean {
  const element = resolveElementFromEventTarget(target)
  if (element === null) return false
  const includeSelect = options?.includeSelect !== false
  const tag = element.tagName.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true
  if (includeSelect && tag === 'SELECT') return true
  if (typeof element.closest === 'function') {
    if (element.closest(includeSelect ? 'input, textarea, select' : 'input, textarea') !== null) {
      return true
    }
    if (options?.includeRoleTextbox === true && element.closest('[role="textbox"]') !== null) {
      return true
    }
  }
  return isContentEditableElement(element)
}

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

const FOCUS_FALLBACK_CONTAINER_SELECTOR = [
  '[role="list"]',
  '[role="listbox"]',
  '[role="tree"]',
  '[role="grid"]',
  '[role="tablist"]',
  '.helmx-list',
  '.helmx-card-grid',
  '[data-helmx-panel]',
  'main#helmx-main',
  'main',
  'aside',
  'section',
].join(', ')

const FOCUS_CANDIDATE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'select:not([disabled])',
  'summary',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

const ROVING_FALLBACK_SELECTOR = [
  '.helmx-list-row-trigger:not([disabled])',
  '.helmx-select-card-trigger:not([disabled])',
  '[role="listitem"] button:not([disabled])',
  '[role="tab"]:not([disabled])',
  'button:not([disabled])',
].join(', ')

export function isElementVisiblyFocusable(element: HTMLElement, excludeRoot?: HTMLElement | null): boolean {
  if (excludeRoot != null && excludeRoot.contains(element)) return false
  if (element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true') return false
  return isElementVisibleInDocument(element, {
    checkInert: true,
    checkAriaHidden: true,
    checkVisibilityStyle: true,
  })
}

function listSurvivingFocusables(container: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement[] {
  const seen = new Set<HTMLElement>()
  const tabbable: HTMLElement[] = []
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(FOCUS_CANDIDATE_SELECTOR))) {
    if (seen.has(el)) continue
    if (!isElementVisiblyFocusable(el, excludeRoot)) continue
    if (el.getAttribute('tabindex') === '-1') continue
    seen.add(el)
    tabbable.push(el)
  }
  if (tabbable.length > 0) return tabbable
  // In roving containers (e.g. after deleting the active row before roving useEffect commits),
  // surviving sibling triggers may still hold tabIndex=-1; allow focusing them directly.
  const roving: HTMLElement[] = []
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(ROVING_FALLBACK_SELECTOR))) {
    if (seen.has(el)) continue
    if (!isElementVisiblyFocusable(el, excludeRoot)) continue
    seen.add(el)
    roving.push(el)
  }
  return roving
}

/**
 * Finds the best focus fallback element in the document (owning container/panel ->
 * surviving ancestor -> `main#helmx-main`), never returning `document.body`.
 */
export function findFallbackFocusTarget(options?: {
  container?: HTMLElement | null
  ancestors?: ReadonlyArray<HTMLElement>
  preferredIndex?: number
  excludeRoot?: HTMLElement | null
}): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const excludeRoot = options?.excludeRoot ?? null
  const preferredIndex = Math.max(0, options?.preferredIndex ?? 0)

  const pickFrom = (root: HTMLElement | null | undefined, index: number): HTMLElement | null => {
    if (root == null || !root.isConnected) return null
    if (excludeRoot !== null && excludeRoot.contains(root)) return null
    const candidates = listSurvivingFocusables(root, excludeRoot)
    if (candidates.length === 0) return null
    return candidates[Math.min(index, candidates.length - 1)] ?? null
  }

  const fromContainer = pickFrom(options?.container, preferredIndex)
  if (fromContainer !== null) return fromContainer

  if (options?.ancestors !== undefined) {
    for (const ancestor of options.ancestors) {
      const fromAncestor = pickFrom(ancestor, 0)
      if (fromAncestor !== null) return fromAncestor
    }
  }

  const main =
    document.querySelector<HTMLElement>('main#helmx-main') ??
    document.querySelector<HTMLElement>('main')
  if (main !== null && isElementVisiblyFocusable(main, excludeRoot)) {
    if (!main.hasAttribute('tabindex')) {
      main.tabIndex = -1
    }
    return main
  }
  return null
}

function readActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body && active !== document.documentElement
    ? active
    : null
}

function elementMatchesFocusVisible(element: HTMLElement): boolean {
  if (typeof element.matches !== 'function') return true
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

function isPassiveScrollRegion(element: HTMLElement): boolean {
  return element.getAttribute('role') === 'region' && element.getAttribute('tabindex') === '0'
}

function findPassiveFocusHost(previous: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement | null {
  const host =
    previous.closest<HTMLElement>(
      '[data-helmx-panel], [role="dialog"], [role="alertdialog"], main#helmx-main, main',
    ) ??
    (typeof document !== 'undefined'
      ? (document.querySelector<HTMLElement>('main#helmx-main') ?? document.querySelector<HTMLElement>('main'))
      : null)
  if (host === null || host === previous) return null
  if (!isElementVisiblyFocusable(host, excludeRoot)) return null
  if (!host.hasAttribute('tabindex')) {
    host.tabIndex = -1
  }
  return host
}

interface CapturedFocusAnchor {
  previous: HTMLElement | null
  previousWasFocusVisible: boolean
  container: HTMLElement | null
  ancestors: HTMLElement[]
  preferredIndex: number
}

function captureFocusAnchor(excludeRoot?: HTMLElement | null): CapturedFocusAnchor {
  const previous = readActiveElement()
  if (previous === null) {
    return {
      previous: null,
      previousWasFocusVisible: false,
      container: null,
      ancestors: [],
      preferredIndex: 0,
    }
  }
  const previousWasFocusVisible = elementMatchesFocusVisible(previous)
  const container = previous.closest<HTMLElement>(FOCUS_FALLBACK_CONTAINER_SELECTOR)
  const ancestors: HTMLElement[] = []
  let cur = previous.parentElement
  while (cur !== null && cur !== document.body && cur !== document.documentElement) {
    ancestors.push(cur)
    cur = cur.parentElement
  }
  let preferredIndex = 0
  if (container !== null) {
    const siblings = listSurvivingFocusables(container, excludeRoot)
    const idx = siblings.indexOf(previous)
    if (idx >= 0) preferredIndex = idx
  }
  return { previous, previousWasFocusVisible, container, ancestors, preferredIndex }
}

export function useDialogFocusReturn(options: DialogFocusReturnOptions): DialogFocusReturnHandlers {
  const { onOpenAutoFocus, onCloseAutoFocus, focusContainerOnOpen, contentRef } = options
  const focusAnchorRef = useRef<CapturedFocusAnchor>({
    previous: null,
    previousWasFocusVisible: false,
    container: null,
    ancestors: [],
    preferredIndex: 0,
  })

  const handleOpenAutoFocus = useCallback(
    (event: Event) => {
      focusAnchorRef.current = captureFocusAnchor(contentRef.current)
      if (onOpenAutoFocus !== undefined) {
        onOpenAutoFocus(event)
        return
      }
      if (focusContainerOnOpen) {
        event.preventDefault()
        contentRef.current?.focus({ preventScroll: true })
      }
    },
    [onOpenAutoFocus, focusContainerOnOpen, contentRef],
  )

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      if (onCloseAutoFocus !== undefined) onCloseAutoFocus(event)
      if (event.defaultPrevented) return
      // If a newer dialog/alertdialog already took focus before Radix's deferred
      // `setTimeout(0)` close-focus fired, do not steal focus back from it.
      if (typeof document !== 'undefined') {
        const active = document.activeElement
        if (
          active instanceof HTMLElement &&
          active !== document.body &&
          active !== document.documentElement &&
          (contentRef.current === null || !contentRef.current.contains(active)) &&
          active.closest('[role="dialog"], [role="alertdialog"]') !== null
        ) {
          event.preventDefault()
          return
        }
      }
      const anchor = focusAnchorRef.current
      const previous = anchor.previous
      if (previous !== null && isElementVisiblyFocusable(previous, contentRef.current)) {
        // When focus only rested on a pointer-clicked passive scroll region (e.g. `.timeline-scroll`),
        // restoring directly to it after closing a dialog with an <input> / Escape would falsely promote
        // it to `:focus-visible`. Return focus to its enclosing pane (`tabIndex=-1`) instead so keyboard
        // context stays intact without flashing a container focus indicator; true keyboard focus restores as-is.
        if (isPassiveScrollRegion(previous) && !anchor.previousWasFocusVisible) {
          const passiveHost = findPassiveFocusHost(previous, contentRef.current)
          if (passiveHost !== null) {
            event.preventDefault()
            passiveHost.focus({ preventScroll: true })
            return
          }
        }
        event.preventDefault()
        previous.focus({ preventScroll: true })
        return
      }
      const fallback = findFallbackFocusTarget({
        container: anchor.container,
        ancestors: anchor.ancestors,
        preferredIndex: anchor.preferredIndex,
        excludeRoot: contentRef.current,
      })
      if (fallback !== null) {
        event.preventDefault()
        fallback.focus({ preventScroll: true })
      }
    },
    [onCloseAutoFocus, contentRef],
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
      if (disabled || event.defaultPrevented || isImeComposingEvent(event)) return
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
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
