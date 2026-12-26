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
import { useModalSheet, useSheetBackdrop } from './mobile-sheet-layout.js'
import { IconButton } from './Button.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext } from './field-context.js'
import { ModalShell, type ModalShellProps } from './DialogFrame.js'
import { useModalWindowGeometry } from './use-modal-window-geometry.js'
import type { WindowRect } from './modal-window-geometry.js'
import { findFallbackFocusTarget, isElementVisiblyFocusable, isImeComposingEvent, listTabStops, OverlayLayerContext } from './primitive-helpers.js'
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

export interface ModalDialogProps extends Omit<ModalShellProps, 'windowControls' | 'close'>,
  Pick<DialogContentProps, 'onOpenAutoFocus' | 'onCloseAutoFocus' | 'onEscapeKeyDown'> {
  open: boolean
  onClose: () => void
  windowId?: string
  windowTitle?: string
  windowStatusTone?: import('./status-light-model.js').StatusLightTone
  size?: ModalDialogSize
  dockable?: boolean
  /** Allow a dockable window to be parked beside the main stage. Defaults to true. */
  allowDock?: boolean
  allowMinimize?: boolean
  defaultWindowMode?: ModalWindowRestoreMode
  onWindowActivate?: () => void
  onWindowModeChange?: (mode: ModalWindowMode) => void
  closeDisabled?: boolean
  closeLabel?: string
  inline?: boolean
  portalContainer?: HTMLElement | null
  closeWatcher?: boolean
  className?: string
  overlayClassName?: string
  'aria-label'?: string
  initialFocus?: 'container' | 'first-field'
  onSubmit?: () => void
  children: ReactNode
}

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

function findMinimizedRestoreButton(windowId: string): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null
  return (
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]')).find(
      (btn) => btn.getAttribute('data-modal-restore-id') === windowId && btn.isConnected,
    ) ?? null
  )
}

function renderShell(props: ModalDialogProps, closeLabel: string, sheet: boolean, windowControls?: ReactNode, windowMode?: ModalWindowMode): ReactNode {
  const { title, description, closeDisabled, onClose } = props
  const nonModal = windowMode && windowMode !== 'modal' && windowMode !== 'fullscreen'
  const close = <IconButton data-sheet-close={sheet || undefined} icon="x" size="sm" label={closeLabel} disabled={closeDisabled}
    onMouseDown={nonModal ? keepPointerFocus : undefined} onClick={windowMode ? onClose : undefined} />
  return (
    <ModalShell
      {...props}
      sheet={sheet}
      title={<DialogTitle className="helmx-modal-title">{title}</DialogTitle>}
      description={hasRenderable(description) ? <DialogDescription className="helmx-modal-desc">{description}</DialogDescription> : undefined}
      windowControls={windowControls}
      close={windowMode ? close : <DialogClose asChild>{close}</DialogClose>}
    />
  )
}

function keepPointerFocus(event: { preventDefault(): void }) {
  event.preventDefault()
}

function modalContentProps(
  props: ModalDialogProps,
  size: ModalDialogSize | 'docked',
  contentRef: { current: HTMLDivElement | null },
  sheet: boolean,
  modalSurface = true,
): DialogContentProps {
  const { onSubmit } = props
  return {
    className: joinClass('helmx-modal', `helmx-modal-${size}`, sheet && 'helmx-mobile-sheet', props.className),
    ...(sheet && { 'data-swipe-ignore': 'true' }),
    'aria-label': props['aria-label'],
    ...(hasRenderable(props.description) ? {} : { 'aria-describedby': undefined }),
    onOpenAutoFocus: props.onOpenAutoFocus ?? (event => {
      event.preventDefault()
      const content = contentRef.current
      if (!modalSurface || content === null) return
      const fields = props.initialFocus === 'first-field'
        ? content.querySelector(':scope > .helmx-modal-body, :scope > .helmx-modal-shell-content > .helmx-modal-main-content > .helmx-modal-body')?.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR)
        : undefined
      const field = fields && Array.from(fields).find((element) => !element.matches(':disabled') && isElementVisiblyFocusable(element))
      ;(field ?? content).focus({ preventScroll: true })
    }),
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

function modalBackdropClass(fullscreen: boolean, sheet: boolean, className?: string): string {
  return joinClass(
    'helmx-modal-backdrop',
    fullscreen ? 'helmx-modal-backdrop-fullscreen' : undefined,
    sheet && 'helmx-mobile-sheet-backdrop',
    className,
  )
}

function DockableFrameWrapper({ mode, modal, hidden, isEffectiveFullscreen, sheet, dockWidthCss, overlayClassName, rect, children }: {
  mode: ModalWindowMode
  modal: boolean
  hidden: boolean
  isEffectiveFullscreen: boolean
  sheet: boolean
  dockWidthCss: string
  overlayClassName?: string
  rect?: WindowRect
  children: ReactNode
}): ReactNode {
  const layer = useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const isModalSurface = mode === 'modal' || mode === 'fullscreen'
  const backdrop = useSheetBackdrop(sheet)
  const wrapperClass = isModalSurface
    ? modalBackdropClass(isEffectiveFullscreen, sheet, overlayClassName)
    : mode === 'docked' ? 'helmx-modal-dock-frame' : `helmx-modal-${mode}-frame`
  const wrapperStyle: CSSProperties | undefined = isModalSurface && layer !== null
    ? ({ zIndex: layer.overlayZIndex, '--dialog-layer-z': layer.overlayZIndex } as CSSProperties)
    : mode === 'docked' ? ({ '--helmx-modal-dock-width': dockWidthCss } as CSSProperties)
      : rect ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height } : undefined
  const Frame = modal ? DialogOverlay : 'div'
  return (
    <Frame
      ref={backdrop}
      data-swipe-ignore={sheet || undefined}
      data-plugin-id={pluginScopeId}
      data-window-mode={mode}
      className={wrapperClass}
      style={wrapperStyle}
      hidden={hidden || undefined}
      aria-hidden={hidden ? 'true' : undefined}
      inert={hidden || undefined}
    >
      {children}
    </Frame>
  )
}

// The frame owns window geometry even when a consumer styles its centered dialog size.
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
    open, onClose, title, windowTitle, icon, size = 'md', allowDock = true, allowMinimize = true,
    defaultWindowMode = 'modal', onWindowModeChange, closeDisabled = false, closeLabel = t(uiCopy.close),
    inline, closeWatcher, overlayClassName,
  } = props
  const resolvedTitleText = (windowTitle?.trim() || extractModalWindowTitleText(title)).trim()
  const windowMeta = { title, statusTone: props.windowStatusTone, titleText: resolvedTitleText, icon, closeDisabled, onClose, allowDock, allowMinimize, windowSize: size }
  const registration = useRef({ windowMeta, defaultWindowMode })
  registration.current = { windowMeta, defaultWindowMode }
  const [fallbackMode, setFallbackMode] = useState<ModalWindowMode>(defaultWindowMode === 'fullscreen' ? 'fullscreen' : 'modal')
  if (!open || savedWindow.current?.id !== windowId) savedWindow.current = null

  useIsomorphicLayoutEffect(() => {
    if (!open || !registry) return
    const split = Boolean(anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'))
    setInsideRightStage(split)
    const { windowMeta: meta, defaultWindowMode: initial } = registration.current
    const fallback = meta.windowSize === 'fullscreen' ? 'fullscreen' : 'modal'
    const allowed = <M extends ModalWindowMode>(mode: M) => split && mode === 'docked' ? fallback : mode
    const saved = savedWindow.current
    registry.register(windowId, { ...meta, allowDock: meta.allowDock && !split },
      allowed(saved?.mode ?? initial), allowed(saved?.restoreMode ?? initial))
    return () => {
      const latest = registry.getEntry(windowId)
      if (openRef.current && latest) savedWindow.current = { id: windowId, mode: latest.mode, restoreMode: latest.restoreMode }
      registry.unregister(windowId)
    }
  }, [open, registry, windowId])

  useIsomorphicLayoutEffect(() => {
    if (!open || !registry) return
    const split = Boolean(anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'))
    registry.updateMeta(windowId, { ...windowMeta, allowDock: allowDock && !split })
  }, [open, registry, windowId, title, resolvedTitleText, icon, props.windowStatusTone, closeDisabled, onClose, allowDock, allowMinimize, size])

  const entry = snap.entries.find((e) => e.id === windowId)
  const canDock = allowDock && registry !== null && snap.canDock && !insideRightStage
  const canMinimize = allowMinimize && registry !== null
  const canFloat = canMinimize && snap.canDock
  const nonDock = size === 'fullscreen' ? 'fullscreen' : 'modal'
  const initialMode = savedWindow.current?.mode ?? defaultWindowMode
  const rawMode = entry?.mode ?? (registry === null ? fallbackMode : initialMode)
  const effectiveMode = rawMode === 'docked' && !canDock ? nonDock
    : rawMode === 'floating' && !canFloat ? nonDock : rawMode
  const isModalSurface = effectiveMode === 'modal' || effectiveMode === 'fullscreen'
  const isDocked = effectiveMode === 'docked'
  const isMinimized = effectiveMode === 'minimized'
  const isFloating = effectiveMode === 'floating'
  const hidden = isMinimized || (snap.floatingWindowsHidden && isFloating)
  const isEffectiveFullscreen = isModalSurface && (effectiveMode === 'fullscreen' || size === 'fullscreen')
  const compact = useModalSheet(open, props.sheet)
  const sheet = compact && isModalSurface && !isEffectiveFullscreen
  // A nested reader needs its own Radix scroll lock above the parent dialog.
  const modal = isModalSurface && (compact || !snap.canDock || (!allowDock && !allowMinimize))
  const geometry = useModalWindowGeometry({
    enabled: open && isFloating && !hidden,
    registry, entry, closeDisabled, hasShelf: snap.minimizedEntries.length > 0,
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
    if (!open || hidden) return
    const container = contentRef.current
    for (const [el, pos] of scrollPositions.current) {
      if (!container?.contains(el)) scrollPositions.current.delete(el)
      else {
        if (el.scrollTop !== pos.top) el.scrollTop = pos.top
        if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
      }
    }
  }, [open, hidden, effectiveMode])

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
    const focusables = listTabStops(container, container)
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

  const preserveFocus = !isModalSurface ? keepPointerFocus : undefined
  const showFullscreenToggle = isFloating || size !== 'fullscreen'
  const maximized = isFloating ? geometry.maximized : effectiveMode === 'fullscreen'
  const toggleMaximized = () => {
    if (isFloating) registry?.setFloatingMaximized(windowId, !maximized)
    else requestMode(maximized ? 'modal' : 'fullscreen')
  }
  const titleLabel = props['aria-label'] || resolvedTitleText || t(uiCopy.restoreWindow)
  const windowControls = canMinimize || canDock || showFullscreenToggle ? (
    <span className="helmx-modal-window-controls">
      {canMinimize && <IconButton icon="minus" size="sm" label={t(uiCopy.minimizeWindow)} disabled={closeDisabled}
        onMouseDown={preserveFocus} onClick={() => requestMode('minimized')} />}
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
          disabled={closeDisabled} onMouseDown={keepPointerFocus} onClick={toggleMaximized} />
      )}
    </span>
  ) : undefined
  const contentSize = isDocked ? 'docked' : isEffectiveFullscreen ? 'fullscreen' : size
  const contentProps = modalContentProps(props, contentSize, contentRef, sheet, isModalSurface)
  const shell = (
    <>
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        <div className="helmx-modal-main-content">
          {renderShell(props, closeLabel, sheet, windowControls, effectiveMode)}
        </div>
      </Activity>
      {isFloating && !maximized && RESIZE_EDGES.map((edge) => <div key={edge} data-window-resize={edge} aria-hidden="true" />)}
    </>
  )

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      <Dialog open={open} modal={modal} overlayActive={open && isModalSurface} inline={inline} closeWatcher={closeWatcher}
        onOpenChange={(isOpen) => { if (!isOpen && isModalSurface && !closeDisabled) onClose() }}>
        {open && <DialogPortal inline={inline} container={props.portalContainer}>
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
              if (hidden || !(event.target instanceof HTMLElement) || !shellHost?.contains(event.target)) return
              const el = event.target
              for (const tracked of scrollPositions.current.keys()) {
                if (!shellHost.contains(tracked)) scrollPositions.current.delete(tracked)
              }
              // Growing the viewport clamps scrollTop and emits a scroll without user input.
              // Keep the original offset until the reader actually moves away from that edge.
              const saved = scrollPositions.current.get(el)
              if (maximized && saved && saved.top > el.scrollTop && saved.left === el.scrollLeft &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return
              if (el.scrollTop === 0 && el.scrollLeft === 0) scrollPositions.current.delete(el)
              else scrollPositions.current.set(el, { top: el.scrollTop, left: el.scrollLeft })
            }}
            onKeyDown={(event) => {
              contentProps.onKeyDown?.(event)
              if (!event.defaultPrevented) handleModalTabKeyDown(event)
            }}
            onPointerDown={geometry.onPointerDown} onPointerMove={geometry.onPointerMove} onPointerUp={geometry.onPointerUp}
            onPointerCancel={geometry.onPointerCancel} onLostPointerCapture={geometry.onPointerCancel}
            onDoubleClick={isFloating && !closeDisabled ? (event) => {
              const target = event.target
              if (target instanceof Element && event.currentTarget.contains(target) && target.closest('.helmx-modal-header') && !target.closest('button, a, input, textarea, [contenteditable]')) toggleMaximized()
            } : undefined}>
            <DockableFrameWrapper mode={effectiveMode} modal={modal} hidden={hidden} isEffectiveFullscreen={isEffectiveFullscreen} rect={geometry.rect}
              sheet={sheet} dockWidthCss={formatModalDockWidthCss(snap.dockRatio)} overlayClassName={overlayClassName}>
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
                <div ref={attachContent} className={contentProps.className} role="complementary" tabIndex={-1} aria-label={titleLabel}
                  style={geometry.rect ? FIT_WINDOW_FRAME : undefined}
                  data-window-mode={effectiveMode} data-dragging={geometry.dragging || undefined} data-drop-to-shelf={geometry.dropping || undefined}
                >
                  {shellHost === null && shell}
                </div>
              )}
            </DockableFrameWrapper>
            {shellHost !== null && createPortal(shell, shellHost)}
          </div>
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
  const sheet = useModalSheet(open, props.sheet) && size !== 'fullscreen'
  const backdrop = useSheetBackdrop(sheet)

  return (
    <Dialog open={open} inline={inline} closeWatcher={closeWatcher} onOpenChange={(isOpen) => { if (!isOpen && !closeDisabled) onClose() }}>
      <DialogPortal inline={inline} container={props.portalContainer}>
        <DialogOverlay ref={backdrop} data-swipe-ignore={sheet || undefined} className={modalBackdropClass(size === 'fullscreen', sheet, overlayClassName)}>
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            {...modalContentProps(props, size, contentRef, sheet)}
            onPointerDownOutside={(event) => { if (closeDisabled) event.preventDefault() }}
            onInteractOutside={(event) => { if (closeDisabled) event.preventDefault() }}
          >
            {renderShell(props, closeLabel, sheet)}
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
