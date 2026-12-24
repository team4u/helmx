import {
  Activity,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { IconButton } from './Button.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext } from './field-context.js'
import { ModalShell } from './DialogFrame.js'
import { useModalWindowGeometry } from './use-modal-window-geometry.js'
import type { WindowRect } from './modal-window-geometry.js'
import { findFallbackFocusTarget, isElementVisiblyFocusable, isImeComposingEvent, OverlayLayerContext } from './primitive-helpers.js'
import {
  extractModalWindowTitleText,
  formatModalDockWidthCss,
  useModalWindowRegistry,
  useModalWindowSnapshot,
  type ModalWindowMode,
  type ModalWindowRestoreMode,
} from './modal-window-model.js'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  type DialogContentProps,
} from './Dialog.js'

export type ModalDialogSize = 'sm' | 'md' | 'lg' | 'fullscreen'

export interface ModalDialogProps {
  open: boolean
  onClose: () => void
  title: ReactNode
  windowId?: string
  windowTitle?: string
  windowStatusTone?: import('./status-light-model.js').StatusLightTone
  icon?: string | ReactNode
  titleExtra?: ReactNode
  meta?: ReactNode
  description?: ReactNode
  headerDetails?: ReactNode
  size?: ModalDialogSize
  /** Fill the viewport at widths up to 680px. */
  fullscreenOnMobile?: boolean
  dockable?: boolean
  /** Allow a dockable window to be parked beside the main stage. Defaults to true. */
  allowDock?: boolean
  allowMinimize?: boolean
  /** Disable shelf hover when the minimized body has no read-only representation. */
  allowPeek?: boolean
  defaultWindowMode?: ModalWindowRestoreMode
  onWindowActivate?: () => void
  onWindowModeChange?: (mode: ModalWindowMode) => void
  /** Enables compact mode in the floating title bar. Shelf previews reuse the same read-only summary. */
  miniContent?: ReactNode
  flushBody?: boolean
  headerActions?: ReactNode
  toolbar?: ReactNode
  footer?: ReactNode
  closeDisabled?: boolean
  closeLabel?: string
  inline?: boolean
  closeWatcher?: boolean
  className?: string
  overlayClassName?: string
  bodyClassName?: string
  'aria-label'?: string
  initialFocus?: 'container' | 'first-field'
  onSubmit?: () => void
  onOpenAutoFocus?: DialogContentProps['onOpenAutoFocus']
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
  onEscapeKeyDown?: DialogContentProps['onEscapeKeyDown']
  children: ReactNode
}

const SIZE_CLASS: Record<ModalDialogSize, string> = {
  sm: 'helmx-modal-sm',
  md: 'helmx-modal-md',
  lg: 'helmx-modal-lg',
  fullscreen: 'helmx-modal-fullscreen',
}

const FOCUSABLE_SELECTOR = [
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

const FIRST_FIELD_SELECTOR = [
  'input:not([type="hidden"]):not([readonly])',
  'textarea:not([readonly])',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
].join(', ')

function listDialogFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false
    if (el.getAttribute('tabindex') === '-1' || el.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      for (let cur: HTMLElement | null = el; cur !== null && cur !== container; cur = cur.parentElement) {
        const s = window.getComputedStyle(cur)
        if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
      }
    }
    return true
  })
}

function findMinimizedRestoreButton(windowId: string): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]')).find(
      (btn) => btn.getAttribute('data-modal-restore-id') === windowId && btn.isConnected,
    ) ?? null
  )
}

function ModalDialogShell({
  props,
  closeLabel,
  windowControls,
  closeNode,
}: {
  props: ModalDialogProps
  closeLabel: string
  windowControls?: ReactNode
  closeNode?: ReactNode
}): ReactNode {
  const hasDescription = hasRenderable(props.description)
  return (
    <ModalShell
      title={<DialogTitle className="helmx-modal-title">{props.title}</DialogTitle>}
      icon={props.icon}
      titleExtra={props.titleExtra}
      meta={props.meta}
      description={hasDescription ? <DialogDescription className="helmx-modal-desc">{props.description}</DialogDescription> : undefined}
      headerDetails={props.headerDetails}
      headerActions={props.headerActions}
      windowControls={windowControls}
      toolbar={props.toolbar}
      close={
        closeNode ?? (
          <DialogClose asChild>
            <IconButton icon="x" size="sm" label={closeLabel} disabled={props.closeDisabled} />
          </DialogClose>
        )
      }
      flushBody={props.flushBody ?? false}
      bodyClassName={props.bodyClassName}
      footer={props.footer}
    >
      {props.children}
    </ModalShell>
  )
}

function modalContentProps(
  props: ModalDialogProps,
  sizeClass: string,
  contentRef: { current: HTMLDivElement | null },
  modalSurface = true,
): DialogContentProps {
  const { onSubmit } = props
  return {
    className: joinClass('helmx-modal', sizeClass, props.className),
    'aria-label': props['aria-label'],
    ...(hasRenderable(props.description) ? {} : { 'aria-describedby': undefined }),
    onOpenAutoFocus(event) {
      if (props.onOpenAutoFocus !== undefined) {
        props.onOpenAutoFocus(event)
        return
      }
      event.preventDefault()
      const content = contentRef.current
      if (!modalSurface || content === null) return
      const fields = props.initialFocus === 'first-field'
        ? content.querySelector(':scope > .helmx-modal-body, :scope > .helmx-modal-shell-content > .helmx-modal-main-content > .helmx-modal-body')?.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR)
        : undefined
      const field = fields && Array.from(fields).find((element) => !element.matches(':disabled') && isElementVisiblyFocusable(element))
      ;(field ?? content).focus({ preventScroll: true })
    },
    onKeyDown: !modalSurface || onSubmit === undefined ? undefined : (event) => {
      if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey === event.metaKey || isImeComposingEvent(event)) return
      // Leave the shortcut to the innermost dialog, including portalled children.
      if (!(event.target instanceof Element) || event.target.closest('[role="dialog"], [role="alertdialog"]') !== contentRef.current) return
      event.preventDefault()
      onSubmit()
    },
    onCloseAutoFocus: props.onCloseAutoFocus,
    onEscapeKeyDown(event) {
      if (!modalSurface || props.closeDisabled) event.preventDefault()
      else props.onEscapeKeyDown?.(event)
    },
  }
}

function modalBackdropClass(fullscreen: boolean, fullscreenOnMobile?: boolean, className?: string): string {
  return joinClass(
    'helmx-modal-backdrop',
    fullscreen ? 'helmx-modal-backdrop-fullscreen' : undefined,
    fullscreenOnMobile ? 'helmx-modal-backdrop-mobile-fullscreen' : undefined,
    className,
  )
}

function DockableFrameWrapper({ mode, hidden, isEffectiveFullscreen, fullscreenOnMobile, dockWidthCss, overlayClassName, rect, children }: {
  mode: ModalWindowMode | 'peek'
  hidden: boolean
  isEffectiveFullscreen: boolean
  fullscreenOnMobile?: boolean
  dockWidthCss: string
  overlayClassName?: string
  rect?: WindowRect
  children: ReactNode
}): ReactNode {
  const layer = useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const isModalSurface = mode === 'modal' || mode === 'fullscreen'
  const wrapperClass = isModalSurface
    ? modalBackdropClass(isEffectiveFullscreen, fullscreenOnMobile, overlayClassName)
    : mode === 'docked' ? 'helmx-modal-dock-frame' : `helmx-modal-${mode}-frame`
  const wrapperStyle: CSSProperties | undefined = isModalSurface && layer !== null
    ? ({ zIndex: layer.overlayZIndex, '--dialog-layer-z': layer.overlayZIndex } as CSSProperties)
    : mode === 'docked' ? ({ '--helmx-modal-dock-width': dockWidthCss } as CSSProperties)
      : rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined
  return (
    <div
      data-plugin-id={pluginScopeId}
      data-window-mode={mode === 'peek' ? 'minimized' : mode}
      data-window-surface={mode}
      className={wrapperClass}
      style={wrapperStyle}
      hidden={hidden || undefined}
      aria-hidden={hidden ? 'true' : undefined}
      inert={hidden || undefined}
    >
      {children}
    </div>
  )
}

// The frame owns window geometry even when a consumer styles its centered dialog size.
const FIT_COMPACT_FRAME: CSSProperties = { width: '100%', height: 'auto', maxWidth: 'none', maxHeight: '100%' }
const FIT_WINDOW_FRAME: CSSProperties = { width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none' }

const RESIZE_EDGES = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as const
const subscribeToClient = () => () => {}
const clientSnapshot = () => true
const serverSnapshot = () => false

function DockableModalDialog(props: ModalDialogProps): ReactNode {
  const t = useUiTranslator()
  const generatedWindowId = useId()
  const windowId = props.windowId ?? generatedWindowId
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const insidePointerDowns = useRef(new WeakSet<Event>())
  const isClient = useSyncExternalStore(subscribeToClient, clientSnapshot, serverSnapshot)
  const [clientHost] = useState(() => {
    if (typeof document === 'undefined') return null
    // Only the modal surface participates in Radix's dismiss/focus layers. Keep one content tree
    // while moving between that surface and the plain window surface.
    const host = document.createElement('div')
    host.className = 'helmx-modal-shell-content'
    return host
  })
  const shellHost = isClient ? clientHost : null
  const scrollPositions = useRef(new Map<HTMLElement, { top: number; left: number }>())
  const savedWindow = useRef<{ id: string; mode: ModalWindowMode; restoreMode: ModalWindowRestoreMode } | null>(null)
  const openRef = useRef(props.open)
  openRef.current = props.open
  const [insideRightStage, setInsideRightStage] = useState(false)

  const {
    open, onClose, title, windowTitle, icon, size = 'md', allowDock = true, allowMinimize = true, allowPeek = true,
    defaultWindowMode = 'modal', onWindowModeChange, closeDisabled = false, closeLabel = t(uiCopy.close),
    inline, closeWatcher, overlayClassName, miniContent,
  } = props
  const hasMiniContent = hasRenderable(miniContent)
  const resolvedTitleText = (windowTitle?.trim() || extractModalWindowTitleText(title)).trim()
  const windowMeta = { title, statusTone: props.windowStatusTone, titleText: resolvedTitleText, icon, closeDisabled, onClose, allowDock, allowMinimize, allowPeek, windowSize: size, hasMiniContent }
  const optionsRef = useRef({ windowMeta, defaultWindowMode })
  optionsRef.current = { windowMeta, defaultWindowMode }
  const [fallbackMode, setFallbackMode] = useState<ModalWindowMode>(defaultWindowMode === 'fullscreen' ? 'fullscreen' : 'modal')
  if (!open || savedWindow.current?.id !== windowId) savedWindow.current = null

  useIsomorphicLayoutEffect(() => {
    const inRightPane = Boolean(anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'))
    setInsideRightStage(inRightPane)
    if (!open || registry === null) return
    const { windowMeta: meta, defaultWindowMode: initial } = optionsRef.current
    const nonDock = meta.windowSize === 'fullscreen' ? 'fullscreen' : 'modal'
    const saved = savedWindow.current
    const candidate = saved?.mode ?? initial
    const restore = saved?.restoreMode ?? initial
    registry.register(windowId,
      { ...meta, allowDock: meta.allowDock && !inRightPane },
      inRightPane && candidate === 'docked' ? nonDock : candidate,
      inRightPane && restore === 'docked' ? nonDock : restore,
    )
    return () => {
      if (openRef.current) {
        const latest = registry.getEntry(windowId)
        if (latest !== undefined) savedWindow.current = { id: windowId, mode: latest.mode, restoreMode: latest.restoreMode }
      }
      registry.unregister(windowId)
    }
  }, [open, registry, windowId])

  useIsomorphicLayoutEffect(() => {
    if (open && registry !== null) {
      const inRightPane = Boolean(anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'))
      registry.updateMeta(windowId, { ...optionsRef.current.windowMeta, allowDock: allowDock && !inRightPane })
    }
  }, [open, registry, windowId, title, resolvedTitleText, icon, props.windowStatusTone, closeDisabled, onClose, allowDock, allowMinimize, allowPeek, hasMiniContent, size])

  const entry = snap.entries.find((e) => e.id === windowId)
  const canDock = allowDock && registry !== null && snap.canDock && !insideRightStage
  const canMinimize = allowMinimize && registry !== null
  const canFloat = canMinimize && snap.canDock
  const nonDock = size === 'fullscreen' ? 'fullscreen' : 'modal'
  const initialMode = savedWindow.current?.mode ?? defaultWindowMode
  const rawMode = entry?.mode ?? (registry === null ? fallbackMode : initialMode)
  const effectiveMode = rawMode === 'docked' && !canDock ? nonDock
    : (rawMode === 'floating' || rawMode === 'mini') && !canFloat ? nonDock
      : rawMode === 'mini' && !hasMiniContent ? 'floating' : rawMode
  const isModalSurface = effectiveMode === 'modal' || effectiveMode === 'fullscreen'
  const isDocked = effectiveMode === 'docked'
  const isMinimized = effectiveMode === 'minimized'
  const isFloating = effectiveMode === 'floating'
  const isMini = effectiveMode === 'mini'
  const peek = isMinimized && snap.peek?.id === windowId ? snap.peek : null
  const hidden = (snap.floatingWindowsHidden && (isFloating || isMini)) || (isMinimized && peek === null)
  const isEffectiveFullscreen = isModalSurface && (effectiveMode === 'fullscreen' || size === 'fullscreen')
  const geometry = useModalWindowGeometry({
    mode: !open || hidden ? null : isFloating ? 'floating' : isMini ? 'mini' : peek ? 'peek' : null,
    registry, entry, anchor: peek?.anchor, closeDisabled, hasShelf: snap.minimizedEntries.length > 0,
    onMinimize: () => requestMode('minimized'),
  })

  const modeRef = useRef(effectiveMode)
  modeRef.current = effectiveMode
  const lastReportedMode = useRef(effectiveMode)
  useIsomorphicLayoutEffect(() => {
    if (open && lastReportedMode.current !== effectiveMode) {
      lastReportedMode.current = effectiveMode
      onWindowModeChange?.(effectiveMode)
    }
  }, [open, effectiveMode, onWindowModeChange])

  const attachContent = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node
    if (node !== null && shellHost !== null && shellHost.parentElement !== node) node.appendChild(shellHost)
  }, [shellHost])

  useIsomorphicLayoutEffect(() => {
    if (!open) scrollPositions.current.clear()
    if (!open || hidden || isMini || (peek && hasMiniContent)) return
    const container = contentRef.current
    for (const [el, pos] of scrollPositions.current) {
      if (!container?.contains(el)) scrollPositions.current.delete(el)
      else {
        if (el.scrollTop !== pos.top) el.scrollTop = pos.top
        if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
      }
    }
  }, [open, hidden, effectiveMode, peek, hasMiniContent])

  const minimizeFromFocus = useRef(false)
  const prevMode = useRef(effectiveMode)
  useEffect(() => {
    const previous = prevMode.current
    prevMode.current = effectiveMode
    if (!open) return
    if (previous !== 'minimized' && isMinimized && minimizeFromFocus.current) {
      minimizeFromFocus.current = false
      const active = document.activeElement
      if (active === document.body || active === document.documentElement || contentRef.current?.contains(active)) {
        ;(findMinimizedRestoreButton(windowId) ?? findFallbackFocusTarget({ excludeRoot: contentRef.current }))?.focus({ preventScroll: true })
      }
    }
  }, [open, effectiveMode, isMinimized, windowId])

  function requestMode(nextMode: ModalWindowMode): void {
    if (nextMode === 'minimized') minimizeFromFocus.current = contentRef.current?.contains(document.activeElement) === true
    if (registry !== null) registry.setMode(windowId, nextMode)
    else setFallbackMode(nextMode)
  }

  const handleModalTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const container = contentRef.current
    if (!isModalSurface || event.key !== 'Tab' || !container || !(event.target instanceof Node) || !container.contains(event.target)) return
    const focusables = listDialogFocusables(container)
    const active = document.activeElement
    const edge = event.shiftKey ? focusables[0] : focusables.at(-1)
    const target = event.shiftKey ? focusables.at(-1) : focusables[0]
    if (target === undefined || active === edge || active === container) {
      event.preventDefault()
      ;(target ?? container).focus()
    }
  }

  const blockOutside = (event: { detail: { originalEvent: Event }; preventDefault: () => void }) => {
    const original = event.detail.originalEvent
    if (closeDisabled || insidePointerDowns.current.has(original) || registry?.isShelfPointerDown(original)) {
      event.preventDefault()
    }
  }

  const keepPointerFocus = (event: { preventDefault(): void }) => event.preventDefault()
  const preserveFocus = !isModalSurface ? keepPointerFocus : undefined
  const showFullscreenToggle = isFloating || size !== 'fullscreen'
  const maximized = isFloating ? geometry.maximized : effectiveMode === 'fullscreen'
  const toggleMaximized = () => {
    if (isFloating) registry?.setFloatingMaximized(windowId, !maximized)
    else requestMode(maximized ? 'modal' : 'fullscreen')
  }
  const titleLabel = props['aria-label'] || resolvedTitleText || t(uiCopy.restoreWindow)
  const expandLabel = `${t(uiCopy.expandWindow)}: ${titleLabel}`
  const minimizeButton = (size: 'sm' | 'xs') => (
    <IconButton icon="minus" size={size} label={t(uiCopy.minimizeWindow)} disabled={closeDisabled} onMouseDown={preserveFocus} onClick={() => requestMode('minimized')} />
  )
  const closeButton = (size: 'sm' | 'xs') => (
    <IconButton icon="x" size={size} label={closeLabel} disabled={closeDisabled} onMouseDown={preserveFocus} onClick={onClose} />
  )
  const windowControls = canMinimize || canDock || showFullscreenToggle ? (
    <span className="helmx-modal-window-controls">
      {isFloating && hasMiniContent && (
        <IconButton icon="picture-in-picture-2" size="sm" label={t(uiCopy.compactWindow)} disabled={closeDisabled}
          onMouseDown={keepPointerFocus} onClick={() => requestMode('mini')} />
      )}
      {canMinimize && minimizeButton('sm')}
      {canDock && (
        <IconButton icon="panel-right" size="sm" variant={isDocked ? 'secondary' : 'ghost'} aria-pressed={isDocked}
          label={isDocked ? t(uiCopy.undockToModal) : t(uiCopy.dockToSide)} disabled={closeDisabled}
          onClick={() => requestMode(isDocked ? 'modal' : 'docked')} />
      )}
      {canFloat && !isFloating && (
        <IconButton icon="external-link" size="sm" label={t(uiCopy.floatWindow)} disabled={closeDisabled}
          onMouseDown={keepPointerFocus} onClick={() => requestMode('floating')} />
      )}
      {showFullscreenToggle && (
        <IconButton icon={maximized ? 'minimize-2' : 'maximize-2'} size="sm" variant={maximized ? 'secondary' : 'ghost'} aria-pressed={maximized}
          label={maximized ? t(isFloating ? uiCopy.restoreWindow : uiCopy.exitFullscreen) : t(isFloating ? uiCopy.maximizeWindow : uiCopy.enterFullscreen)}
          disabled={closeDisabled} onMouseDown={preserveFocus} onClick={toggleMaximized} />
      )}
    </span>
  ) : undefined
  const contentSizeClass = isDocked ? 'helmx-modal-docked' : isEffectiveFullscreen ? 'helmx-modal-fullscreen' : SIZE_CLASS[size]
  const contentProps = modalContentProps(props, contentSizeClass, contentRef, isModalSurface)
  const className = contentProps.className
  const useCompactBody = isMini || (peek !== null && hasMiniContent)
  const shell = (
    <>
      {(isMini || peek) && (
        <div className="helmx-modal-compact-header" data-mini-drag={isMini || undefined}>
          <span className="truncate">{titleLabel}</span>
          <span className="helmx-modal-window-controls">
            {isMini && minimizeButton('xs')}
            {closeButton('xs')}
          </span>
        </div>
      )}
      <Activity mode={hidden || useCompactBody ? 'hidden' : 'visible'}>
        <div className="helmx-modal-main-content" inert={peek !== null || undefined}>
          <ModalDialogShell props={props} closeLabel={closeLabel} windowControls={windowControls} closeNode={closeButton('sm')} />
        </div>
      </Activity>
      {useCompactBody && <div className="helmx-modal-compact-body" inert>{miniContent}</div>}
      {(isMini || peek) && (
        <button type="button" data-mini-drag={isMini || undefined} className="helmx-modal-preview-open" disabled={closeDisabled} aria-label={expandLabel} title={t(uiCopy.expandWindow)}
          onMouseDown={keepPointerFocus} onClick={(event) => {
            const dragged = geometry.consumeDragClick()
            if (peek || event.detail === 0 || !dragged) requestMode('floating')
          }} />
      )}
      {isFloating && !maximized && RESIZE_EDGES.map((edge) => <div key={edge} data-window-resize={edge} aria-hidden="true" />)}
    </>
  )

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      <Dialog open={open} modal={false} overlayActive={open && isModalSurface} inline={inline} closeWatcher={closeWatcher}
        onOpenChange={(isOpen) => { if (!isOpen && isModalSurface && !closeDisabled) onClose() }}>
        {open && <DialogPortal inline={inline}>
          <DockableFrameWrapper mode={peek ? 'peek' : effectiveMode} hidden={hidden} isEffectiveFullscreen={isEffectiveFullscreen} rect={geometry.rect}
            fullscreenOnMobile={props.fullscreenOnMobile} dockWidthCss={formatModalDockWidthCss(snap.dockRatio)} overlayClassName={overlayClassName}>
            <div className="helmx-modal-event-scope"
              onFocusCapture={isFloating ? props.onWindowActivate : undefined}
              onPointerDownCapture={(event) => {
                if (isFloating) props.onWindowActivate?.()
                // Radix defers outside dismissal until click, when an icon hit by the press may have been replaced.
                if (isModalSurface && event.target instanceof Node && contentRef.current?.contains(event.target)) {
                  insidePointerDowns.current.add(event.nativeEvent)
                }
              }}
              onScrollCapture={(event) => {
                if (hidden || useCompactBody || !(event.target instanceof HTMLElement) || !shellHost?.contains(event.target)) return
                const el = event.target
                for (const tracked of scrollPositions.current.keys()) {
                  if (!shellHost.contains(tracked)) scrollPositions.current.delete(tracked)
                }
                if (el.scrollTop === 0 && el.scrollLeft === 0) scrollPositions.current.delete(el)
                else scrollPositions.current.set(el, { top: el.scrollTop, left: el.scrollLeft })
              }}
              onKeyDown={(event) => {
                contentProps.onKeyDown?.(event)
                if (!event.defaultPrevented) handleModalTabKeyDown(event)
              }}
              onMouseDown={peek ? keepPointerFocus : undefined}
              onPointerEnter={peek ? registry?.cancelPeekDismiss : undefined} onPointerLeave={peek ? registry?.schedulePeekDismiss : undefined}
              onPointerDown={geometry.onPointerDown} onPointerMove={geometry.onPointerMove} onPointerUp={geometry.onPointerUp}
              onPointerCancel={geometry.onPointerCancel} onLostPointerCapture={geometry.onPointerCancel}
              onDoubleClick={isFloating && !closeDisabled ? (event) => {
                const target = event.target
                if (target instanceof Element && event.currentTarget.contains(target) && target.closest('.helmx-modal-header') && !target.closest('button, a, input, textarea, [contenteditable]')) toggleMaximized()
              } : undefined}>
              {isModalSurface ? (
                <DialogContent {...contentProps} ref={attachContent} tabIndex={-1} aria-modal="true" data-window-mode={effectiveMode}
                  onCloseAutoFocus={(event) => {
                    if (openRef.current && modeRef.current !== 'modal' && modeRef.current !== 'fullscreen') {
                      const active = document.activeElement
                      if (minimizeFromFocus.current || (active !== document.body && active !== document.documentElement && !contentRef.current?.contains(active))) event.preventDefault()
                    } else props.onCloseAutoFocus?.(event)
                  }}
                  onFocusOutside={(event) => event.preventDefault()} onPointerDownOutside={blockOutside} onInteractOutside={blockOutside}>
                  {shellHost === null && shell}
                </DialogContent>
              ) : (
                <div ref={attachContent} className={className} role="complementary" tabIndex={-1} aria-label={peek ? `${t(uiCopy.peekWindow)}: ${titleLabel}` : titleLabel}
                  style={useCompactBody ? FIT_COMPACT_FRAME : geometry.rect ? FIT_WINDOW_FRAME : undefined}
                  data-anchor-bottom={Boolean(peek || (isMini && entry?.miniCorner.startsWith('bottom'))) || undefined}
                  data-window-mode={effectiveMode} data-dragging={geometry.dragging || undefined} data-drop-to-shelf={geometry.dropping || undefined}
                >
                  {shellHost === null && shell}
                </div>
              )}
              {shellHost !== null && createPortal(shell, shellHost)}
            </div>
          </DockableFrameWrapper>
        </DialogPortal>}
      </Dialog>
    </>
  )
}

function StandardModalDialog(props: ModalDialogProps): ReactNode {
  const t = useUiTranslator()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const {
    open,
    onClose,
    size = 'md',
    closeDisabled = false,
    closeLabel = t(uiCopy.close),
    inline,
    closeWatcher,
    overlayClassName,
  } = props

  return (
    <Dialog open={open} inline={inline} closeWatcher={closeWatcher} onOpenChange={(isOpen) => { if (!isOpen && !closeDisabled) onClose() }}>
      <DialogPortal inline={inline}>
        <DialogOverlay className={modalBackdropClass(size === 'fullscreen', props.fullscreenOnMobile, overlayClassName)}>
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            {...modalContentProps(props, SIZE_CLASS[size], contentRef)}
            onPointerDownOutside={(event) => { if (closeDisabled) event.preventDefault() }}
            onInteractOutside={(event) => { if (closeDisabled) event.preventDefault() }}
          >
            <ModalDialogShell props={props} closeLabel={closeLabel} />
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}

export function ModalDialog(props: ModalDialogProps): ReactNode {
  return (
    <FieldContext.Provider value={null}>
      {props.dockable === true ? <DockableModalDialog {...props} /> : <StandardModalDialog {...props} />}
    </FieldContext.Provider>
  )
}
