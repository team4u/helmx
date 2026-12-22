import { useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { HelmxIconName } from '../icons.js'
import { joinClass } from '../join-class.js'
import { useScreenTabHost } from '../screen-host.js'
import { uiCopy } from '../ui-copy.js'
import { resolveLocalizedText, useUiLocale, type HelmxLocale } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { Button, IconButton } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import { useArrowItemNavigation } from './roving-nav.js'
import { WindowTopContext } from './window-viewport.js'
import { computeTouchSelectionLayout, readSelectionVisualViewport } from './use-selection-ask.js'

export type SelectionAskBarPlacement = 'floating' | 'touch-floating' | 'bottom-dock'

export interface SelectionAnchorRect {
  top: number
  bottom?: number
  left: number
  width?: number
  height?: number
  endBottom?: number
  centerX?: number
}

/** Secondary inline action (formatting, link, ...) rendered beside "Ask AI" inside the shared selection bar. */
export interface SelectionAskAction {
  readonly id: string
  readonly icon: HelmxIconName
  readonly label: string
  readonly title?: string
  readonly active?: boolean
  readonly disabled?: boolean
  readonly onSelect: () => void
}

export interface SelectionAskBarProps {
  open: boolean
  selectionText: string
  placement?: SelectionAskBarPlacement
  anchorRect?: SelectionAnchorRect | null
  locale?: HelmxLocale
  askLabel?: string
  askTitle?: string
  active?: boolean
  /** Omit to build an actions-only bar (e.g. inline formatting without an AI ask target). */
  onAskSelection?: (selectionText: string) => void
  /** Inline actions rendered after "Ask AI"; they share the bar's selection-preserving pointer guards and roving focus. */
  actions?: ReadonlyArray<SelectionAskAction>
  onDismiss?: () => void
  className?: string
}

const VIEWPORT_MARGIN = 8
const BLOCKING_OVERLAY_SELECTOR =
  '[role="alertdialog"], [role="dialog"], [role="menu"], [role="listbox"], .helmx-popover-content, .helmx-dropdown-content, .helmx-select-popover, [data-md-find-bar="true"]'
const OVERLAY_POPUP_SELECTOR =
  '.helmx-popover-content, .helmx-select-popover, .helmx-dropdown-content, .composer-popover, [role="dialog"]:not(.right-stage-overlay-dialog), [data-radix-popper-content-wrapper]'

const preventDefaultEvent = (e: { preventDefault: () => void }) => e.preventDefault()

function isVisibleElement(el: Element | null): boolean {
  if (!el || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if ((cur as HTMLElement).hidden || cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert') || (cur as HTMLElement).style?.display === 'none') {
      return false
    }
    if (win) {
      try {
        const s = win.getComputedStyle(cur)
        if (s.display === 'none' || s.visibility === 'hidden') return false
      } catch { /* ignore */ }
    }
  }
  return true
}

function hasBlockingOverlayAbove(barEl: HTMLElement): boolean {
  const owningDialog = barEl.closest('[role="dialog"]')
  for (const overlay of barEl.ownerDocument.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (overlay === owningDialog || !isVisibleElement(overlay)) continue
    if (overlay.getAttribute('role') === 'listbox' && overlay.closest('.helmx-workbench-view, .helmx-pane') !== null && overlay.closest(OVERLAY_POPUP_SELECTOR) === null) {
      continue
    }
    return true
  }
  return false
}

function isEventInForeignPanel(barEl: HTMLElement, event: KeyboardEvent): boolean {
  const ownPanel = barEl.closest('[data-helmx-panel]')
  if (!ownPanel) return false
  const targetPanel = event.target instanceof Element ? event.target.closest('[data-helmx-panel]') : null
  const activePanel = barEl.ownerDocument.activeElement instanceof Element ? barEl.ownerDocument.activeElement.closest('[data-helmx-panel]') : null
  return (targetPanel !== null && targetPanel !== ownPanel) || (activePanel !== null && activePanel !== ownPanel)
}

function computeFloatingCssVars(anchor: SelectionAnchorRect, measured: { width: number; height: number } | null, viewportTop: number): CSSProperties {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : undefined
  const w = measured && measured.width > 0 ? measured.width : 104
  const h = measured && measured.height > 0 ? measured.height : 40
  const bottom = anchor.bottom ?? (anchor.height !== undefined ? anchor.top + anchor.height : anchor.top + 20)
  const rawTop = anchor.top - viewportTop < Math.max(52, h + 4 + VIEWPORT_MARGIN) ? bottom + 8 : anchor.top - (h + 4)
  const clamp = (val: number, min: number, max: number = Infinity) => Math.round(Math.max(min, Math.min(val, max)))
  return {
    ['--helmx-sel-top' as string]: `${clamp(rawTop, viewportTop + VIEWPORT_MARGIN, vh !== undefined ? vh - h - VIEWPORT_MARGIN : undefined)}px`,
    ['--helmx-sel-left' as string]: `${clamp(anchor.left, VIEWPORT_MARGIN, vw !== undefined ? vw - w - VIEWPORT_MARGIN : undefined)}px`,
  }
}

export function SelectionAskBar({
  open, selectionText, placement = 'floating', anchorRect = null, locale: localeProp,
  askLabel, askTitle, active = true, onAskSelection, actions, onDismiss, className,
}: SelectionAskBarProps): ReactNode {
  const viewportTop = useContext(WindowTopContext)
  const contextLocale = useUiLocale()
  const locale = localeProp ?? contextLocale
  const { active: screenActive } = useScreenTabHost()
  const effectiveActive = active && screenActive
  const barRef = useRef<HTMLDivElement | null>(null)
  const [measuredSize, setMeasuredSize] = useState<{ width: number; height: number } | null>(null)
  const [, setViewportTick] = useState(0)

  const trimmed = selectionText.trim()
  const visible = open && trimmed !== '' && (onAskSelection !== undefined || (actions?.length ?? 0) > 0)
  const isTouchPlacement = placement === 'touch-floating' || placement === 'bottom-dock'
  const isDesktopFloating = placement === 'floating' && anchorRect !== null
  const needsMeasure = isDesktopFloating || isTouchPlacement

  // Single-stop roving: Tab lands once on the bar, Left/Right move across "Ask AI" and the inline actions.
  const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector: 'button', orientation: 'horizontal', roving: true, enabled: visible })
  const assignBarRef = (el: HTMLDivElement | null): void => { barRef.current = el; nav.containerRef.current = el }

  useIsomorphicLayoutEffect(() => {
    const el = barRef.current
    if (!visible || !needsMeasure || !el || el.offsetWidth <= 0 || el.offsetHeight <= 0) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    setMeasuredSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }))
  }, [visible, needsMeasure, locale, askLabel, actions])

  useEffect(() => {
    if (!visible || !isTouchPlacement || typeof window === 'undefined') return
    const vv = window.visualViewport
    if (!vv) return
    const onChange = () => setViewportTick((n) => n + 1)
    vv.addEventListener('resize', onChange)
    vv.addEventListener('scroll', onChange)
    return () => {
      vv.removeEventListener('resize', onChange)
      vv.removeEventListener('scroll', onChange)
    }
  }, [visible, isTouchPlacement])

  useEffect(() => {
    if (!visible || !effectiveActive || onDismiss === undefined || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      const barEl = barRef.current
      if (event.defaultPrevented || isImeComposingEvent(event) || event.key !== 'Escape' || !barEl || !isVisibleElement(barEl)) return
      if (hasBlockingOverlayAbove(barEl) || isEventInForeignPanel(barEl, event)) return
      event.preventDefault()
      event.stopPropagation()
      onDismiss()
    }
    const doc = barRef.current?.ownerDocument ?? document
    const target: EventTarget = doc.defaultView ?? doc
    target.addEventListener('keydown', handleKeyDown as EventListener, true)
    return () => target.removeEventListener('keydown', handleKeyDown as EventListener, true)
  }, [visible, effectiveActive, onDismiss])

  if (!visible) return null

  const label = askLabel ?? resolveLocalizedText(uiCopy.askAi, locale)
  const touchLayout = isTouchPlacement
    ? computeTouchSelectionLayout(
        anchorRect,
        readSelectionVisualViewport(typeof window !== 'undefined' ? window : null),
        measuredSize,
        placement === 'bottom-dock',
        viewportTop,
      )
    : null
  const effectivePlacement = touchLayout
    ? touchLayout.mode
    : isDesktopFloating
      ? 'floating'
      : 'inline'
  const placementClass =
    effectivePlacement === 'bottom-dock'
      ? joinClass(
          'helmx-selection-ask-bar--bottom-dock',
          touchLayout?.useVisualViewportVars ? 'helmx-selection-ask-bar--bottom-dock-vv' : undefined,
        )
      : effectivePlacement === 'touch-floating'
        ? 'helmx-selection-ask-bar--touch-floating'
        : effectivePlacement === 'floating'
          ? 'helmx-selection-ask-bar--floating'
          : 'helmx-selection-ask-bar--inline'
  const barStyle = touchLayout
    ? touchLayout.vars
    : isDesktopFloating
      ? computeFloatingCssVars(anchorRect, measuredSize, viewportTop)
      : undefined
  const showDismissButton = isTouchPlacement && onDismiss !== undefined
  const visibleActions = actions?.filter((a) => a.disabled !== true) ?? []

  return (
    <div
      ref={assignBarRef}
      role="toolbar"
      aria-label={resolveLocalizedText(uiCopy.selectionActions, locale)}
      className={joinClass('helmx-selection-ask-bar', placementClass, visibleActions.length > 0 ? 'helmx-selection-ask-bar--actions' : undefined, className)}
      style={barStyle}
      data-helmx-selection-bar="true"
      data-placement={effectivePlacement}
      tabIndex={-1}
      onKeyDown={nav.onKeyDown}
      onFocusCapture={nav.onFocusCapture}
    >
      {onAskSelection !== undefined ? (
        <Button
          variant="primary" size="sm" icon="sparkles" className="helmx-selection-ask-button"
          title={askTitle ?? label}
          onPointerDown={preventDefaultEvent}
          onMouseDown={preventDefaultEvent}
          onClick={() => onAskSelection(trimmed)}
        >
          {label}
        </Button>
      ) : null}
      {visibleActions.map((action) => (
        <IconButton
          key={action.id} variant="ghost" size="sm" icon={action.icon} label={action.label}
          title={action.title ?? action.label} active={action.active === true} disabled={action.disabled === true}
          className="helmx-selection-ask-action" data-selection-action={action.id}
          onPointerDown={preventDefaultEvent}
          onMouseDown={preventDefaultEvent}
          onClick={action.onSelect}
        />
      ))}
      {showDismissButton ? (
        <IconButton
          variant="ghost" size="sm" icon="x"
          label={resolveLocalizedText(uiCopy.dismissSelectionBar, locale)}
          onPointerDown={preventDefaultEvent}
          onMouseDown={preventDefaultEvent}
          onClick={onDismiss}
        />
      ) : null}
    </div>
  )
}
