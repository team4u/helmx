/**
 * Unified `28px` (`sm` tier) text-selection action toolbar (`SelectionAskBar`).
 *
 * Helmx UI HIG standard for read-only prose, Markdown/file/artifact previews,
 * and diffs:
 * - Desktop (`'floating'`): Quiet Surface floating bar anchored above the active
 *   selection (auto-flips below near top edge and clamps inside viewport bounds).
 * - Touch / narrow viewport (`'bottom-dock'`): centered bottom dock with a
 *   compact `×` dismiss `<IconButton>`.
 * - Preserves browser selection on `pointerdown` / `mousedown` until `click` runs.
 * - Stack-aware `Escape` dismissal: closes the bar without dismissing an owning
 *   `<ModalDialog>`, while yielding to any open popover/menu/dialog above it or
 *   to another split pane.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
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
  /** Explicit placement mode: desktop floating near selection, or mobile/touch bottom dock. */
  placement?: SelectionAskBarPlacement
  /** Optional viewport coordinates of the active selection (used in `'floating'` mode). */
  anchorRect?: SelectionAnchorRect | null
  /** Optional explicit locale override (defaults to `useUiLocale()`). */
  locale?: HelmxLocale
  /** Optional custom button label (defaults to localized "Ask AI" / "问 AI"). */
  askLabel?: string
  /** Optional custom button tooltip title (defaults to `askLabel`). */
  askTitle?: string
  /** Whether the owning view/tab is currently active (combined with `useScreenTabHost().active`). */
  active?: boolean
  onAskSelection: (selectionText: string) => void
  onDismiss?: () => void
  className?: string
}

const VIEWPORT_MARGIN = 8
const FLIP_BELOW_THRESHOLD_TOP = 52
const FLOATING_OFFSET_ABOVE_GAP = 4
const FLOATING_OFFSET_BELOW = 8
const ESTIMATED_FLOATING_BAR_WIDTH = 104
const ESTIMATED_FLOATING_BAR_HEIGHT = 40

const BLOCKING_OVERLAY_SELECTOR = [
  '[role="alertdialog"]',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '.helmx-popover-content',
  '.helmx-dropdown-content',
  '.helmx-select-popover',
].join(', ')

const OVERLAY_POPUP_SELECTOR = [
  '.helmx-popover-content',
  '.helmx-select-popover',
  '.helmx-dropdown-content',
  '.composer-popover',
  '[role="dialog"]:not(.right-stage-overlay-dialog)',
  '[data-radix-popper-content-wrapper]',
].join(', ')

const INFLOW_STAGE_SELECTOR = '.helmx-workbench-view, .helmx-pane'

function preserveSelectionOnPointerDown(event: PointerEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function preserveSelectionOnMouseDown(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault()
}

function isVisibleElement(el: Element | null): boolean {
  if (el === null || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  let cur: Element | null = el
  while (cur !== null) {
    if ((cur as HTMLElement).hidden === true) return false
    if (cur.getAttribute('aria-hidden') === 'true') return false
    if (cur.hasAttribute('inert')) return false
    if ((cur as HTMLElement).style?.display === 'none') return false
    if (win !== null && win !== undefined) {
      try {
        const computed = win.getComputedStyle(cur)
        if (computed.display === 'none' || computed.visibility === 'hidden') return false
      } catch {
        // Ignore detached or cross-realm elements.
      }
    }
    cur = cur.parentElement
  }
  return true
}

function hasBlockingOverlayAbove(barEl: HTMLElement): boolean {
  const doc = barEl.ownerDocument
  const owningDialog = barEl.closest('[role="dialog"]')
  for (const overlay of doc.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (owningDialog !== null && overlay === owningDialog) continue
    if (!isVisibleElement(overlay)) continue
    if (
      overlay.getAttribute('role') === 'listbox' &&
      overlay.closest(INFLOW_STAGE_SELECTOR) !== null &&
      overlay.closest(OVERLAY_POPUP_SELECTOR) === null
    ) {
      continue
    }
    return true
  }
  return false
}

function isEventInForeignPanel(barEl: HTMLElement, event: KeyboardEvent): boolean {
  const ownPanel = barEl.closest('[data-helmx-panel]')
  if (ownPanel === null) return false
  const targetPanel = event.target instanceof Element ? event.target.closest('[data-helmx-panel]') : null
  if (targetPanel !== null && targetPanel !== ownPanel) return true
  const activeEl = barEl.ownerDocument.activeElement
  const activePanel = activeEl instanceof Element ? activeEl.closest('[data-helmx-panel]') : null
  if (activePanel !== null && activePanel !== ownPanel) return true
  return false
}

function computeFloatingCssVars(
  anchorRect: SelectionAnchorRect,
  measuredSize: { width: number; height: number } | null,
): CSSProperties {
  const viewportWidth =
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined
  const viewportHeight =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : undefined

  const barWidth =
    measuredSize !== null && measuredSize.width > 0 ? measuredSize.width : ESTIMATED_FLOATING_BAR_WIDTH
  const barHeight =
    measuredSize !== null && measuredSize.height > 0 ? measuredSize.height : ESTIMATED_FLOATING_BAR_HEIGHT

  const selectionBottom =
    anchorRect.bottom ??
    (anchorRect.height !== undefined ? anchorRect.top + anchorRect.height : anchorRect.top + 20)

  const flipThreshold = Math.max(FLIP_BELOW_THRESHOLD_TOP, barHeight + FLOATING_OFFSET_ABOVE_GAP + VIEWPORT_MARGIN)
  const rawTop =
    anchorRect.top < flipThreshold
      ? selectionBottom + FLOATING_OFFSET_BELOW
      : anchorRect.top - (barHeight + FLOATING_OFFSET_ABOVE_GAP)

  const maxTop =
    viewportHeight !== undefined
      ? Math.max(VIEWPORT_MARGIN, viewportHeight - barHeight - VIEWPORT_MARGIN)
      : undefined
  const clampedTop = Math.round(
    maxTop !== undefined
      ? Math.min(Math.max(VIEWPORT_MARGIN, rawTop), maxTop)
      : Math.max(VIEWPORT_MARGIN, rawTop),
  )

  const maxLeft =
    viewportWidth !== undefined
      ? Math.max(VIEWPORT_MARGIN, viewportWidth - barWidth - VIEWPORT_MARGIN)
      : undefined
  const clampedLeft = Math.round(
    maxLeft !== undefined
      ? Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.left), maxLeft)
      : Math.max(VIEWPORT_MARGIN, anchorRect.left),
  )

  return {
    ['--helmx-sel-top' as string]: `${clampedTop}px`,
    ['--helmx-sel-left' as string]: `${clampedLeft}px`,
  }
}

export function SelectionAskBar({
  open,
  selectionText,
  placement = 'floating',
  anchorRect = null,
  locale: localeProp,
  askLabel,
  askTitle,
  active = true,
  onAskSelection,
  onDismiss,
  className,
}: SelectionAskBarProps): ReactNode {
  const uiLocale = useUiLocale()
  const locale = localeProp ?? uiLocale
  const { active: screenActive } = useScreenTabHost()
  const effectiveActive = active && screenActive
  const barRef = useRef<HTMLDivElement | null>(null)
  const [measuredSize, setMeasuredSize] = useState<{ width: number; height: number } | null>(null)

  const trimmed = selectionText.trim()
  const visible = open && trimmed !== ''
  const isBottomDock = placement === 'bottom-dock'
  const isFloating = !isBottomDock && anchorRect !== null
  const effectivePlacement = isBottomDock ? 'bottom-dock' : isFloating ? 'floating' : 'inline'

  useIsomorphicLayoutEffect(() => {
    if (!visible || !isFloating) return
    const el = barRef.current
    if (el === null) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    if (width <= 0 || height <= 0) return
    setMeasuredSize((prev) => (prev !== null && prev.width === width && prev.height === height ? prev : { width, height }))
  }, [visible, isFloating, locale, askLabel])

  useEffect(() => {
    if (!visible || !effectiveActive || onDismiss === undefined || typeof document === 'undefined') return
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return
      if (event.key !== 'Escape') return
      const barEl = barRef.current
      if (!isVisibleElement(barEl) || barEl === null) return
      if (hasBlockingOverlayAbove(barEl)) return
      if (isEventInForeignPanel(barEl, event)) return
      event.preventDefault()
      event.stopPropagation()
      onDismiss()
    }
    const doc = barRef.current?.ownerDocument ?? document
    const target: EventTarget = doc.defaultView ?? doc
    target.addEventListener('keydown', handleKeyDown as EventListener, true)
    return () => {
      target.removeEventListener('keydown', handleKeyDown as EventListener, true)
    }
  }, [visible, effectiveActive, onDismiss])

  if (!visible) {
    return null
  }

  const label = askLabel ?? resolveLocalizedText(uiCopy.askAi, locale)
  const title = askTitle ?? label
  const toolbarAria = resolveLocalizedText(uiCopy.selectionActions, locale)
  const dismissLabel = resolveLocalizedText(uiCopy.dismissSelectionBar, locale)

  const positionStyle: CSSProperties | undefined = isFloating
    ? computeFloatingCssVars(anchorRect, measuredSize)
    : undefined

  const rootClass = joinClass(
    'helmx-selection-ask-bar',
    isBottomDock
      ? 'helmx-selection-ask-bar--bottom-dock'
      : isFloating
        ? 'helmx-selection-ask-bar--floating'
        : 'helmx-selection-ask-bar--inline',
    className,
  )

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={toolbarAria}
      className={rootClass}
      style={positionStyle}
      data-helmx-selection-bar="true"
      data-placement={effectivePlacement}
    >
      <Button
        variant="primary"
        size="sm"
        icon="sparkles"
        title={title}
        onPointerDown={preserveSelectionOnPointerDown}
        onMouseDown={preserveSelectionOnMouseDown}
        onClick={() => onAskSelection(trimmed)}
      >
        {label}
      </Button>
      {isBottomDock && onDismiss !== undefined ? (
        <IconButton
          variant="ghost"
          size="sm"
          icon="x"
          label={dismissLabel}
          onPointerDown={preserveSelectionOnPointerDown}
          onMouseDown={preserveSelectionOnMouseDown}
          onClick={onDismiss}
        />
      ) : null}
    </div>
  )
}
