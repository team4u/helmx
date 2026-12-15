import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { useScreenTabHost } from '../screen-host.js'
import { uiCopy } from '../ui-copy.js'
import { resolveLocalizedText, useUiLocale, type HelmxLocale } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { Button, IconButton } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'

export type SelectionAskBarPlacement = 'floating' | 'bottom-dock'

export interface SelectionAnchorRect {
  top: number
  bottom?: number
  left: number
  width?: number
  height?: number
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
  onAskSelection: (selectionText: string) => void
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

function computeFloatingCssVars(anchor: SelectionAnchorRect, measured: { width: number; height: number } | null): CSSProperties {
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined
  const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : undefined
  const w = measured && measured.width > 0 ? measured.width : 104
  const h = measured && measured.height > 0 ? measured.height : 40
  const bottom = anchor.bottom ?? (anchor.height !== undefined ? anchor.top + anchor.height : anchor.top + 20)
  const rawTop = anchor.top < Math.max(52, h + 4 + VIEWPORT_MARGIN) ? bottom + 8 : anchor.top - (h + 4)
  const clamp = (val: number, max: number | undefined) => Math.round(max !== undefined ? Math.min(Math.max(VIEWPORT_MARGIN, val), max) : Math.max(VIEWPORT_MARGIN, val))
  return {
    ['--helmx-sel-top' as string]: `${clamp(rawTop, vh !== undefined ? Math.max(VIEWPORT_MARGIN, vh - h - VIEWPORT_MARGIN) : undefined)}px`,
    ['--helmx-sel-left' as string]: `${clamp(anchor.left, vw !== undefined ? Math.max(VIEWPORT_MARGIN, vw - w - VIEWPORT_MARGIN) : undefined)}px`,
  }
}

export function SelectionAskBar({
  open, selectionText, placement = 'floating', anchorRect = null, locale: localeProp,
  askLabel, askTitle, active = true, onAskSelection, onDismiss, className,
}: SelectionAskBarProps): ReactNode {
  const contextLocale = useUiLocale()
  const locale = localeProp ?? contextLocale
  const { active: screenActive } = useScreenTabHost()
  const effectiveActive = active && screenActive
  const barRef = useRef<HTMLDivElement | null>(null)
  const [measuredSize, setMeasuredSize] = useState<{ width: number; height: number } | null>(null)

  const trimmed = selectionText.trim()
  const visible = open && trimmed !== ''
  const isBottomDock = placement === 'bottom-dock'
  const isFloating = !isBottomDock && anchorRect !== null

  useIsomorphicLayoutEffect(() => {
    const el = barRef.current
    if (!visible || !isFloating || !el || el.offsetWidth <= 0 || el.offsetHeight <= 0) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    setMeasuredSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }))
  }, [visible, isFloating, locale, askLabel])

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
  const effectivePlacement = isBottomDock ? 'bottom-dock' : isFloating ? 'floating' : 'inline'
  const placementClass = isBottomDock
    ? 'helmx-selection-ask-bar--bottom-dock'
    : isFloating
      ? 'helmx-selection-ask-bar--floating'
      : 'helmx-selection-ask-bar--inline'

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={resolveLocalizedText(uiCopy.selectionActions, locale)}
      className={joinClass('helmx-selection-ask-bar', placementClass, className)}
      style={isFloating ? computeFloatingCssVars(anchorRect, measuredSize) : undefined}
      data-helmx-selection-bar="true"
      data-placement={effectivePlacement}
    >
      <Button
        variant="primary"
        size="sm"
        icon="sparkles"
        title={askTitle ?? label}
        onPointerDown={preventDefaultEvent}
        onMouseDown={preventDefaultEvent}
        onClick={() => onAskSelection(trimmed)}
      >
        {label}
      </Button>
      {isBottomDock && onDismiss !== undefined ? (
        <IconButton
          variant="ghost"
          size="sm"
          icon="x"
          label={resolveLocalizedText(uiCopy.dismissSelectionBar, locale)}
          onPointerDown={preventDefaultEvent}
          onMouseDown={preventDefaultEvent}
          onClick={onDismiss}
        />
      ) : null}
    </div>
  )
}
