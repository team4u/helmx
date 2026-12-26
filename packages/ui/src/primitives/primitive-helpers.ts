import * as React from 'react'
import { createContext, useCallback, useRef, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { useWindowCollisionPadding } from './window-viewport.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'

export interface ImeComposingEventLike {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

export function isImeComposingEvent(event: ImeComposingEventLike | null | undefined): boolean {
  if (event == null) return false
  return event.isComposing === true || event.keyCode === 229 || event.nativeEvent?.isComposing === true || event.nativeEvent?.keyCode === 229
}

/** The owner of an overlay also owns its uncontrolled open state. */
export function useOpenState({ open, defaultOpen = false, onOpenChange }: {
  open?: boolean; defaultOpen?: boolean; onOpenChange?: (next: boolean) => void
}) {
  const [local, setLocal] = React.useState(defaultOpen)
  const change = useCallback((next: boolean) => {
    if (open === undefined) setLocal(next)
    onOpenChange?.(next)
  }, [open, onOpenChange])
  return [open ?? local, change] as const
}

/** Wait for the portal to attach before selecting the editable contents. */
export function useSelectOnOpen(open: boolean, input: React.RefObject<HTMLInputElement | null>) {
  React.useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      input.current?.focus()
      input.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [open, input])
}

export interface OverlayLayer {
  overlayZIndex: number
  contentZIndex: number
}

export const OverlayLayerContext = React.createContext<OverlayLayer | null>(null)

/**
 * Host hook for containers that keep a subtree mounted while hiding it (e.g. the collapsed right
 * stage): dialog layers opened from inside register their content element so the host can dismiss
 * them before the hide, while their Radix listeners are still attached. Trigger-anchored layers
 * (menus, popovers) are found through their triggers and need no registration.
 */
export interface FloatingLayerRegistry { register: (layer: HTMLElement) => () => void }
export const FloatingLayerRegistryContext = React.createContext<FloatingLayerRegistry | null>(null)
export function useRegisterFloatingLayer(ref: React.RefObject<HTMLElement | null>): void {
  const registry = React.useContext(FloatingLayerRegistryContext)
  React.useEffect(() => {
    const layer = ref.current
    if (!registry || !layer) return
    return registry.register(layer)
  }, [registry, ref])
}

interface OverlayEntry { content: HTMLElement | null }

const overlayStack = new Set<OverlayEntry>()
const overlayStackListeners = new Set<() => void>()

export function subscribeOverlayStack(listener: () => void): () => void {
  overlayStackListeners.add(listener)
  return () => { overlayStackListeners.delete(listener) }
}

export const getOpenOverlayCount = (): number => overlayStack.size
const getHasOpenOverlaySnapshot = (): boolean => overlayStack.size > 0
const getHasOpenOverlayServerSnapshot = (): boolean => false

export function useHasOpenOverlay(): boolean {
  return React.useSyncExternalStore(subscribeOverlayStack, getHasOpenOverlaySnapshot, getHasOpenOverlayServerSnapshot)
}

function getTopOverlayContent(): HTMLElement | null | undefined {
  const top = [...overlayStack].at(-1)
  return top?.content
}

/** Undefined means no modal is open. Null means its content has yet to attach. */
export function useTopOverlayContent(): HTMLElement | null | undefined {
  return React.useSyncExternalStore(subscribeOverlayStack, getTopOverlayContent, () => undefined)
}

function notifyOverlayStack(): void {
  for (const listener of overlayStackListeners) listener()
}

export function useOverlayLayer(open: boolean): readonly [OverlayLayer | null, (content: HTMLElement | null) => void] {
  const [entry] = React.useState<OverlayEntry>(() => ({ content: null }))
  const getSnapshot = React.useCallback(() => [...overlayStack].indexOf(entry), [entry])
  const index = React.useSyncExternalStore(subscribeOverlayStack, getSnapshot, () => -1)
  const setContent = React.useCallback((content: HTMLElement | null) => {
    if (entry.content === content) return
    entry.content = content
    if (overlayStack.has(entry)) notifyOverlayStack()
  }, [entry])

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    overlayStack.add(entry)
    notifyOverlayStack()
    return () => {
      overlayStack.delete(entry)
      notifyOverlayStack()
    }
  }, [entry, open])

  const base = 1000 + Math.max(index, 0) * 100
  const layer = React.useMemo(() => open ? { overlayZIndex: base, contentZIndex: base + 1 } : null, [open, base])
  return [layer, setContent]
}

export function useOverlayChildStyle(style?: React.CSSProperties): React.CSSProperties | undefined {
  const layer = React.useContext(OverlayLayerContext)
  return layer === null ? style : { ...style, zIndex: layer.contentZIndex + 1 }
}

/** Apply the same plugin scope, overlay layer and window insets to Radix poppers. */
export function usePopperProps<P extends {
  className?: string
  style?: React.CSSProperties
  collisionPadding?: Parameters<typeof useWindowCollisionPadding>[0]
}>(base: string, { className, style, collisionPadding, ...rest }: P) {
  return {
    'data-plugin-id': useUiScopeId(),
    className: joinClass(base, className),
    style: useOverlayChildStyle(style),
    collisionPadding: useWindowCollisionPadding(collisionPadding),
    ...rest,
  }
}

export interface DialogFocusReturnOptions {
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
  focusContainerOnOpen: boolean
  contentRef: React.RefObject<HTMLElement | null>
}

export interface DialogFocusReturnHandlers {
  onOpenAutoFocus: (event: Event) => void
  onCloseAutoFocus: (event: Event) => void
}

const FOCUS_FALLBACK_CONTAINER_SELECTOR =
  '[role="list"], [role="listbox"], [role="tree"], [role="grid"], [role="tablist"], .helmx-list, .helmx-card-grid, [data-helmx-panel], main#helmx-main, main, aside, section'
const FOCUS_CANDIDATE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), summary, [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"])'
const ROVING_FALLBACK_SELECTOR =
  '.helmx-list-row-trigger:not([disabled]), .helmx-select-card-trigger:not([disabled]), [role="listitem"] button:not([disabled]), [role="tab"]:not([disabled]), button:not([disabled])'

/** Cache only paths verified during one synchronous scan, up to the exclusive boundary. */
export function isVisibleThrough(element: HTMLElement, boundary: HTMLElement | null, visible?: Set<HTMLElement>): boolean {
  if (element.getAttribute('aria-disabled') === 'true' || element.closest('[hidden], [inert], [aria-hidden="true"]')) return false
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true
  for (let cur: HTMLElement | null = element; cur && cur !== boundary && !visible?.has(cur); cur = cur.parentElement) {
    const s = window.getComputedStyle(cur)
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
  }
  if (visible) {
    for (let cur: HTMLElement | null = element; cur && cur !== boundary && !visible.has(cur); cur = cur.parentElement) visible.add(cur)
  }
  return true
}

export function isElementVisiblyFocusable(element: HTMLElement, excludeRoot?: HTMLElement | null): boolean {
  return element.isConnected && !excludeRoot?.contains(element) && !element.hasAttribute('disabled') && isVisibleThrough(element, document.body)
}

export function listTabStops(container: HTMLElement, boundary: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement[] {
  const visible = new Set<HTMLElement>()
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUS_CANDIDATE_SELECTOR)).filter(el =>
    el.getAttribute('tabindex') !== '-1' && !el.hasAttribute('disabled') && !excludeRoot?.contains(el) && isVisibleThrough(el, boundary, visible),
  )
}

function listSurvivingFocusables(container: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement[] {
  const tabbable = listTabStops(container, document.body, excludeRoot)
  if (tabbable.length > 0) return tabbable
  return Array.from(container.querySelectorAll<HTMLElement>(ROVING_FALLBACK_SELECTOR)).filter((el) =>
    isElementVisiblyFocusable(el, excludeRoot),
  )
}

export function findFallbackFocusTarget(options?: {
  container?: HTMLElement | null
  ancestors?: ReadonlyArray<HTMLElement>
  preferredIndex?: number
  excludeRoot?: HTMLElement | null
}): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const excludeRoot = options?.excludeRoot ?? null
  const pickFrom = (root: HTMLElement | null | undefined, index: number): HTMLElement | null => {
    if (root == null || !root.isConnected || (excludeRoot !== null && excludeRoot.contains(root))) return null
    const list = listSurvivingFocusables(root, excludeRoot)
    return list.length === 0 ? null : (list[Math.min(index, list.length - 1)] ?? null)
  }
  const fromContainer = pickFrom(options?.container, Math.max(0, options?.preferredIndex ?? 0))
  if (fromContainer !== null) return fromContainer
  for (const ancestor of options?.ancestors ?? []) {
    const found = pickFrom(ancestor, 0)
    if (found !== null) return found
  }
  const main = document.querySelector<HTMLElement>('main#helmx-main') ?? document.querySelector<HTMLElement>('main')
  if (main !== null && isElementVisiblyFocusable(main, excludeRoot)) {
    if (!main.hasAttribute('tabindex')) main.tabIndex = -1
    return main
  }
  return null
}

function readActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  return active instanceof HTMLElement && active !== document.body && active !== document.documentElement ? active : null
}

export function elementMatchesFocusVisible(el: HTMLElement): boolean {
  if (typeof el.matches !== 'function') return true
  try { return el.matches(':focus-visible') } catch { return true }
}

function findPassiveFocusHost(previous: HTMLElement, excludeRoot?: HTMLElement | null): HTMLElement | null {
  const host =
    previous.closest<HTMLElement>('[data-helmx-panel], [role="dialog"], [role="alertdialog"], main#helmx-main, main') ??
    (typeof document !== 'undefined' ? (document.querySelector<HTMLElement>('main#helmx-main') ?? document.querySelector<HTMLElement>('main')) : null)
  if (host === null || host === previous || !isElementVisiblyFocusable(host, excludeRoot)) return null
  if (!host.hasAttribute('tabindex')) host.tabIndex = -1
  return host
}

interface CapturedFocusAnchor {
  previous: HTMLElement | null
  previousWasFocusVisible: boolean
  container: HTMLElement | null
  ancestors: HTMLElement[]
  preferredIndex: number
}

const EMPTY_ANCHOR: CapturedFocusAnchor = { previous: null, previousWasFocusVisible: false, container: null, ancestors: [], preferredIndex: 0 }

export function focusAncestors(element: HTMLElement | null): HTMLElement[] {
  const ancestors: HTMLElement[] = []
  for (let cur = element?.parentElement; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
    ancestors.push(cur)
  }
  return ancestors
}

export function focusMovedToOverlay(content: HTMLElement | null, includeMenus = false): boolean {
  const active = readActiveElement()
  const selector = includeMenus ? '[role="dialog"], [role="alertdialog"], [role="menu"]' : '[role="dialog"], [role="alertdialog"]'
  return active !== null && !content?.contains(active) && active.closest(selector) !== null
}

function captureFocusAnchor(excludeRoot?: HTMLElement | null): CapturedFocusAnchor {
  const previous = readActiveElement()
  if (previous === null) return EMPTY_ANCHOR
  const container = previous.closest<HTMLElement>(FOCUS_FALLBACK_CONTAINER_SELECTOR)
  const ancestors = focusAncestors(previous)
  const idx = container !== null ? listSurvivingFocusables(container, excludeRoot).indexOf(previous) : -1
  return { previous, previousWasFocusVisible: elementMatchesFocusVisible(previous), container, ancestors, preferredIndex: Math.max(0, idx) }
}

/** Return to the opener, or to the nearest surviving target after a destructive action. */
export function returnOverlayFocus(
  event: Event,
  content: HTMLElement | null,
  anchor: Partial<CapturedFocusAnchor>,
  fromMenu = false,
): void {
  if (event.defaultPrevented) return
  if (fromMenu) event.preventDefault()
  if (focusMovedToOverlay(content, fromMenu)) {
    event.preventDefault()
    return
  }
  const { previous } = anchor
  let target = previous && isElementVisiblyFocusable(previous, content) ? previous : null
  if (!target) target = findFallbackFocusTarget({ ...anchor, excludeRoot: content })
  else if (!fromMenu && !anchor.previousWasFocusVisible && target.matches('[role="region"][tabindex="0"]')) {
    target = findPassiveFocusHost(target, content) ?? target
  }
  if (target) {
    event.preventDefault()
    target.focus({ preventScroll: true })
  }
}

export function useDialogFocusReturn({
  onOpenAutoFocus,
  onCloseAutoFocus,
  focusContainerOnOpen,
  contentRef,
}: DialogFocusReturnOptions): DialogFocusReturnHandlers {
  const focusAnchorRef = useRef<CapturedFocusAnchor>(EMPTY_ANCHOR)

  const handleOpenAutoFocus = useCallback((event: Event) => {
    // Waking an Activity re-runs autofocus after the resume button has left the DOM.
    const anchor = captureFocusAnchor(contentRef.current)
    if (anchor.previous || !focusAnchorRef.current.previous?.isConnected) focusAnchorRef.current = anchor
    if (onOpenAutoFocus) onOpenAutoFocus(event)
    else if (focusContainerOnOpen) {
      event.preventDefault()
      contentRef.current?.focus({ preventScroll: true })
    }
  }, [onOpenAutoFocus, focusContainerOnOpen, contentRef])

  const handleCloseAutoFocus = useCallback((event: Event) => {
    onCloseAutoFocus?.(event)
    returnOverlayFocus(event, contentRef.current, focusAnchorRef.current)
  }, [onCloseAutoFocus, contentRef])

  return { onOpenAutoFocus: handleOpenAutoFocus, onCloseAutoFocus: handleCloseAutoFocus }
}

export const INTERACTIVE_DESCENDANT_SELECTOR =
  'button, a, input, select, textarea, label, summary, [contenteditable="true"], [contenteditable=""], [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="combobox"], [role="option"], [role="tab"], [role="slider"], [role="menuitem"], [role="link"]'

export function hasSelectionInside(container: HTMLElement): boolean {
  if (typeof window === 'undefined') return false
  const sel = window.getSelection?.()
  if (!sel || sel.isCollapsed || sel.toString().length === 0) return false
  if ((sel.anchorNode !== null && container.contains(sel.anchorNode)) || (sel.focusNode !== null && container.contains(sel.focusNode))) return true
  for (let i = 0; i < (sel.rangeCount ?? 0); i++) {
    if (container.contains(sel.getRangeAt(i).commonAncestorContainer)) return true
  }
  return false
}

export function shouldTriggerSurfaceClick(event: React.MouseEvent<HTMLElement>): boolean {
  if (event.defaultPrevented || hasSelectionInside(event.currentTarget)) return false
  if (event.target instanceof Element) {
    const interactive = event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR)
    if (interactive !== null && event.currentTarget.contains(interactive)) return false
  }
  return true
}

export const ScreenToolbarContext = createContext(false)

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
  target: { value: T; name?: string }
}

export interface MultiSelectChangeEvent<T extends string = string> {
  target: { value: T[]; name?: string }
}
