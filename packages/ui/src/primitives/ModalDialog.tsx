/**
 * Unified centered & dockable modal dialog shell shared by host views and plugins.
 *
 * Symmetric to `DetailDrawer`: wraps the SSR-safe Radix `Dialog` primitives
 * from this package around the shared `ModalShell` skeleton over the canonical
 * `.helmx-modal*` CSS vocabulary (the single modal vocabulary of this package;
 * `ConfirmDialog` renders the same shell) — backdrop blur, 14px surface
 * radius, 1px hairline dividers, composable icon/title/titleExtra/description/
 * headerActions/body/footer slots, and `sm | md | lg | fullscreen` width tiers.
 *
 * When `dockable` is enabled, the same live React subtree can transition with
 * zero unmounting across:
 * - `'modal'` (centered dialog with backdrop, default),
 * - `'fullscreen'` (`100vw x 100dvh`),
 * - `'docked'` (non-modal side-by-side right workbench panel over `ModalDockStageSlot`),
 * - `'minimized'` (parked live in `ModalMinimizedBar` for 0ms exact-state restore; the shelf records
 *   its native `pointerdown` in the registry and the restore tap is matched by event identity, so it
 *   never counts as an outside tap even though Radix defers `pointerDownOutside` to the ensuing
 *   `click` — by then the shelf may already be unmounted).
 *
 * This file only exports components and TS types (Fast Refresh friendly).
 */
import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { IconButton } from './Button.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext } from './field-context.js'
import { ModalShell } from './ModalShell.js'
import {
  findFallbackFocusTarget,
  isImeComposingEvent,
  OverlayLayerContext,
} from './primitive-helpers.js'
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
  /** Whether the modal is open (fully controlled). */
  open: boolean
  /** Close request (invoked by close button, Escape, or outside click unless `closeDisabled`). */
  onClose: () => void
  /** Main dialog title rendered in `DialogTitle` (associated via `aria-labelledby`). */
  title: ReactNode
  /** Optional stable window identifier registered in `ModalWindowRegistry` when `dockable` is enabled. */
  windowId?: string
  /** Optional plain-text label used in the minimized window bar when `title` is complex JSX. */
  windowTitle?: string
  /** Optional leading icon in the header: HelmxIcon name string or custom ReactNode. */
  icon?: string | ReactNode
  /** Optional inline extras right of the title (badges, version tags, status pills). */
  titleExtra?: ReactNode
  /** Optional muted subtitle rendered in `DialogDescription` (associated via `aria-describedby`). */
  description?: ReactNode
  /** Dialog width tier: `'sm'` (440px), `'md'` (540px default), `'lg'` (680px), or `'fullscreen'` (100vw x 100dvh). */
  size?: ModalDialogSize
  /**
   * Enable universal PC workbench window controls in the header:
   * minimize to shelf, dock side-by-side on desktop, and fullscreen toggle,
   * preserving the live React/DOM subtree across all modes without unmounting.
   */
  dockable?: boolean
  /** Initial window presentation mode when `dockable` is enabled (defaults to `'modal'`). */
  defaultWindowMode?: ModalWindowRestoreMode
  /** Notified whenever the effective window presentation mode changes while `dockable` is enabled. */
  onWindowModeChange?: (mode: ModalWindowMode) => void
  /** Remove default body padding/scroll so full-bleed viewers or custom lists control their own scroll region. */
  flushBody?: boolean
  /** Optional actions rendered on the right of the header before window controls and close button. */
  headerActions?: ReactNode
  /** Optional secondary toolbar rendered directly below the header and above the body. */
  toolbar?: ReactNode
  /** Optional footer action bar; omit to render no footer. */
  footer?: ReactNode
  /** Disable close button and block Escape / outside-click dismissal (e.g. while saving). */
  closeDisabled?: boolean
  /** Accessible name / tooltip for the header close button (defaults to the shared UI locale). */
  closeLabel?: string
  /** Force inline rendering without a DOM portal (SSR renders inline automatically). */
  inline?: boolean
  /** Extra class name appended to `.helmx-modal`. */
  className?: string
  /** Extra class name appended to `.helmx-modal-backdrop`. */
  overlayClassName?: string
  /** Extra class name appended to `.helmx-modal-body`. */
  bodyClassName?: string
  /** Explicit accessible name override; omit to use the `DialogTitle` association. */
  'aria-label'?: string
  /** Override Radix open auto-focus behavior (defaults to focusing the modal container, not the close button). */
  onOpenAutoFocus?: DialogContentProps['onOpenAutoFocus']
  /** Override Radix close auto-focus behavior (call `event.preventDefault()` to manage focus manually). */
  onCloseAutoFocus?: DialogContentProps['onCloseAutoFocus']
  /** Optional Escape key hook passed through to `DialogContent` when not `closeDisabled`. */
  onEscapeKeyDown?: DialogContentProps['onEscapeKeyDown']
  /** Modal body content. */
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

function listDialogFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false
    if (el.getAttribute('tabindex') === '-1') return false
    if (el.closest('[hidden], [inert], [aria-hidden="true"]') !== null) return false
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      let cur: HTMLElement | null = el
      while (cur !== null && cur !== container) {
        const style = window.getComputedStyle(cur)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
          return false
        }
        cur = cur.parentElement
      }
    }
    return true
  })
}

function findMinimizedRestoreButton(windowId: string): HTMLButtonElement | null {
  if (typeof document === 'undefined') return null
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-modal-restore-id]'))) {
    if (btn.getAttribute('data-modal-restore-id') === windowId && btn.isConnected) {
      return btn
    }
  }
  return null
}

function DockableFrameWrapper({
  mode,
  isEffectiveFullscreen,
  dockWidthCss,
  overlayClassName,
  children,
}: {
  mode: ModalWindowMode
  isEffectiveFullscreen: boolean
  dockWidthCss: string
  overlayClassName?: string
  children: ReactNode
}): ReactNode {
  const layer = useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const isModalSurface = mode === 'modal' || mode === 'fullscreen'
  const isDocked = mode === 'docked'
  const isMinimized = mode === 'minimized'

  const wrapperClass = isMinimized
    ? 'helmx-modal-minimized-frame'
    : isDocked
      ? 'helmx-modal-dock-frame'
      : joinClass(
          'helmx-modal-backdrop',
          isEffectiveFullscreen ? 'helmx-modal-backdrop-fullscreen' : undefined,
          overlayClassName,
        )

  const wrapperStyle: CSSProperties | undefined = isModalSurface && layer !== null
    ? ({ zIndex: layer.overlayZIndex, '--dialog-layer-z': layer.overlayZIndex } as CSSProperties)
    : isDocked
      ? ({ '--helmx-modal-dock-width': dockWidthCss } as CSSProperties)
      : undefined

  return (
    <div
      data-plugin-id={pluginScopeId}
      data-window-mode={mode}
      className={wrapperClass}
      style={wrapperStyle}
      hidden={isMinimized || undefined}
      aria-hidden={isMinimized ? 'true' : undefined}
      inert={isMinimized || undefined}
    >
      {children}
    </div>
  )
}

function DockableModalDialog(props: ModalDialogProps): ReactNode {
  const t = useUiTranslator()
  const generatedWindowId = useId()
  const windowId = props.windowId ?? generatedWindowId
  const registry = useModalWindowRegistry()
  const snap = useModalWindowSnapshot()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const scrollMapRef = useRef<Map<HTMLElement, { top: number; left: number }>>(new Map())
  const persistedWindowStateRef = useRef<{
    mode: ModalWindowMode
    restoreMode: ModalWindowRestoreMode
  } | null>(null)
  const prevWindowIdRef = useRef(windowId)
  if (prevWindowIdRef.current !== windowId) {
    prevWindowIdRef.current = windowId
    persistedWindowStateRef.current = null
  }
  const openRef = useRef(props.open)
  openRef.current = props.open
  const [insideRightStage, setInsideRightStage] = useState(false)

  const {
    open,
    onClose,
    title,
    windowTitle,
    icon,
    titleExtra,
    description,
    size = 'md',
    defaultWindowMode = 'modal',
    onWindowModeChange,
    flushBody = false,
    headerActions,
    toolbar,
    footer,
    closeDisabled = false,
    closeLabel = t(uiCopy.close),
    inline,
    className,
    overlayClassName,
    bodyClassName,
    'aria-label': ariaLabel,
    onOpenAutoFocus,
    onCloseAutoFocus,
    onEscapeKeyDown,
    children,
  } = props

  const [fallbackMode, setFallbackMode] = useState<ModalWindowMode>(defaultWindowMode)
  const resolvedTitleText = (windowTitle?.trim() || extractModalWindowTitleText(title)).trim()

  if (!open) {
    persistedWindowStateRef.current = null
  }

  useIsomorphicLayoutEffect(() => {
    const inRightPane = Boolean(
      anchorRef.current?.closest('[data-helmx-panel="split"], .helmx-right-pane'),
    )
    setInsideRightStage(inRightPane)

    if (!open) {
      scrollMapRef.current.clear()
      persistedWindowStateRef.current = null
      if (registry !== null) registry.unregister(windowId)
      return
    }
    if (registry === null) return

    const fallbackNonDockMode: ModalWindowRestoreMode = size === 'fullscreen' ? 'fullscreen' : 'modal'
    const saved = persistedWindowStateRef.current
    const candidateMode: ModalWindowMode = saved?.mode ?? defaultWindowMode
    const candidateRestoreMode: ModalWindowRestoreMode =
      saved?.restoreMode ?? (candidateMode === 'minimized' ? defaultWindowMode : candidateMode)
    const registerMode: ModalWindowMode =
      inRightPane && candidateMode === 'docked' ? fallbackNonDockMode : candidateMode
    const registerRestoreMode: ModalWindowRestoreMode =
      inRightPane && candidateRestoreMode === 'docked' ? fallbackNonDockMode : candidateRestoreMode

    registry.register(
      windowId,
      { title, titleText: resolvedTitleText, icon, closeDisabled, onClose },
      registerMode,
      registerRestoreMode,
    )
    return () => {
      if (openRef.current) {
        const latest = registry.getEntry(windowId)
        if (latest !== undefined) {
          persistedWindowStateRef.current = {
            mode: latest.mode,
            restoreMode: latest.restoreMode,
          }
        }
      }
      registry.unregister(windowId)
    }
  }, [open, registry, windowId, defaultWindowMode, size])

  useIsomorphicLayoutEffect(() => {
    if (!open || registry === null) return
    registry.updateMeta(windowId, {
      title,
      titleText: resolvedTitleText,
      icon,
      closeDisabled,
      onClose,
    })
  }, [open, registry, windowId, title, resolvedTitleText, icon, closeDisabled, onClose])

  const registeredEntry = registry !== null ? snap.entries.find((e) => e.id === windowId) : undefined
  if (open && registeredEntry !== undefined) {
    persistedWindowStateRef.current = {
      mode: registeredEntry.mode,
      restoreMode: registeredEntry.restoreMode,
    }
  }
  const rawMode: ModalWindowMode =
    registry !== null
      ? (registeredEntry?.mode ?? persistedWindowStateRef.current?.mode ?? defaultWindowMode)
      : fallbackMode

  const canDock = registry !== null && snap.canDock && !insideRightStage
  const canMinimize = registry !== null
  const effectiveMode: ModalWindowMode =
    rawMode === 'docked' && !canDock
      ? (size === 'fullscreen' ? 'fullscreen' : 'modal')
      : rawMode

  const isModalSurface = effectiveMode === 'modal' || effectiveMode === 'fullscreen'
  const isDocked = effectiveMode === 'docked'
  const isMinimized = effectiveMode === 'minimized'
  const isEffectiveFullscreen =
    !isDocked && !isMinimized && (effectiveMode === 'fullscreen' || size === 'fullscreen')

  const onWindowModeChangeRef = useRef(onWindowModeChange)
  onWindowModeChangeRef.current = onWindowModeChange
  const lastReportedModeRef = useRef<ModalWindowMode>(effectiveMode)

  useIsomorphicLayoutEffect(() => {
    if (!open) return
    if (lastReportedModeRef.current !== effectiveMode) {
      lastReportedModeRef.current = effectiveMode
      onWindowModeChangeRef.current?.(effectiveMode)
    }
  }, [open, effectiveMode])

  // Restore descendant scroll offsets whenever returning from minimized or switching geometry.
  useIsomorphicLayoutEffect(() => {
    if (!open || isMinimized) return
    const container = contentRef.current
    if (!container) return
    for (const [el, pos] of scrollMapRef.current) {
      if (!container.contains(el)) {
        scrollMapRef.current.delete(el)
        continue
      }
      if (el.scrollTop !== pos.top) el.scrollTop = pos.top
      if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
    }
  }, [open, effectiveMode, isMinimized])

  const prevMinimizedRef = useRef<boolean>(isMinimized)
  const hadFocusInsideRef = useRef<boolean>(false)

  useEffect(() => {
    const wasMinimized = prevMinimizedRef.current
    prevMinimizedRef.current = isMinimized
    if (!open) {
      hadFocusInsideRef.current = false
      return
    }
    if (!wasMinimized && isMinimized) {
      const active = typeof document !== 'undefined' ? document.activeElement : null
      const focusLostOrInside =
        hadFocusInsideRef.current ||
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        (active instanceof Node && contentRef.current?.contains(active) === true)
      hadFocusInsideRef.current = false
      if (focusLostOrInside) {
        const restoreBtn = findMinimizedRestoreButton(windowId)
        if (restoreBtn !== null) {
          restoreBtn.focus({ preventScroll: true })
        } else {
          findFallbackFocusTarget({ excludeRoot: contentRef.current })?.focus({ preventScroll: true })
        }
      }
      return
    }
    if (wasMinimized && !isMinimized) {
      contentRef.current?.focus({ preventScroll: true })
    }
  }, [open, isMinimized, windowId])

  const requestMode = (nextMode: ModalWindowMode): void => {
    if (nextMode === 'minimized' && typeof document !== 'undefined') {
      const active = document.activeElement
      hadFocusInsideRef.current =
        active instanceof Node && contentRef.current?.contains(active) === true
    }
    if (registry !== null) {
      registry.setMode(windowId, nextMode)
    } else {
      setFallbackMode(nextMode)
    }
  }

  const handleScrollCapture = (event: UIEvent<HTMLDivElement>): void => {
    if (isMinimized) return
    const target = event.target
    if (target instanceof HTMLElement) {
      scrollMapRef.current.set(target, { top: target.scrollTop, left: target.scrollLeft })
    }
  }

  const handleModalTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!isModalSurface || event.key !== 'Tab') return
    const container = contentRef.current
    if (!container) return
    const focusables = listDialogFocusables(container)
    if (focusables.length === 0) {
      event.preventDefault()
      container.focus()
      return
    }
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const inside = active instanceof HTMLElement && container.contains(active)
    if (event.shiftKey) {
      if (!inside || active === first || active === container) {
        event.preventDefault()
        last.focus()
      }
    } else if (!inside || active === last || active === container) {
      event.preventDefault()
      first.focus()
    }
  }

  const showFullscreenToggle = size !== 'fullscreen'
  const showWindowControls = canMinimize || canDock || showFullscreenToggle
  const hasDescription = hasRenderable(description)
  const dockWidthCss = formatModalDockWidthCss(snap.dockRatio)

  const contentSizeClass = isDocked
    ? 'helmx-modal-docked'
    : isEffectiveFullscreen
      ? 'helmx-modal-fullscreen'
      : SIZE_CLASS[size]

  const windowControls = showWindowControls ? (
    <span className="helmx-modal-window-controls">
      {canMinimize ? (
        <IconButton
          icon="minus"
          size="sm"
          variant="ghost"
          label={t(uiCopy.minimizeWindow)}
          disabled={closeDisabled}
          onClick={() => requestMode('minimized')}
        />
      ) : null}
      {canDock ? (
        <IconButton
          icon="panel-right"
          size="sm"
          variant={isDocked ? 'secondary' : 'ghost'}
          aria-pressed={isDocked}
          label={isDocked ? t(uiCopy.undockToModal) : t(uiCopy.dockToSide)}
          disabled={closeDisabled}
          onClick={() => requestMode(isDocked ? 'modal' : 'docked')}
        />
      ) : null}
      {showFullscreenToggle ? (
        <IconButton
          icon={effectiveMode === 'fullscreen' ? 'minimize-2' : 'maximize-2'}
          size="sm"
          variant={effectiveMode === 'fullscreen' ? 'secondary' : 'ghost'}
          aria-pressed={effectiveMode === 'fullscreen'}
          label={effectiveMode === 'fullscreen' ? t(uiCopy.exitFullscreen) : t(uiCopy.enterFullscreen)}
          disabled={closeDisabled}
          onClick={() => requestMode(effectiveMode === 'fullscreen' ? 'modal' : 'fullscreen')}
        />
      ) : null}
    </span>
  ) : undefined

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" />
      <Dialog
        open={open}
      modal={false}
      overlayActive={open && isModalSurface}
      inline={inline}
      onOpenChange={(isOpen) => {
        if (!isOpen && isModalSurface && !closeDisabled) onClose()
      }}
    >
      <DialogPortal inline={inline}>
        <DockableFrameWrapper
          mode={effectiveMode}
          isEffectiveFullscreen={isEffectiveFullscreen}
          dockWidthCss={dockWidthCss}
          overlayClassName={overlayClassName}
        >
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            role={isModalSurface ? 'dialog' : 'complementary'}
            aria-modal={isModalSurface ? true : undefined}
            data-window-mode={effectiveMode}
            className={joinClass('helmx-modal', contentSizeClass, className)}
            aria-label={ariaLabel}
            {...(hasDescription ? {} : { 'aria-describedby': undefined })}
            onScrollCapture={handleScrollCapture}
            onFocusCapture={() => {
              if (!isMinimized) hadFocusInsideRef.current = true
            }}
            onKeyDown={handleModalTabKeyDown}
            onOpenAutoFocus={(event) => {
              if (onOpenAutoFocus !== undefined) {
                onOpenAutoFocus(event)
                return
              }
              event.preventDefault()
              if (isModalSurface) {
                contentRef.current?.focus({ preventScroll: true })
              }
            }}
            onCloseAutoFocus={onCloseAutoFocus}
            onFocusOutside={(event) => {
              event.preventDefault()
            }}
            onEscapeKeyDown={(event) => {
              if (isImeComposingEvent(event) || !isModalSurface || closeDisabled) {
                event.preventDefault()
                return
              }
              onEscapeKeyDown?.(event)
            }}
            onPointerDownOutside={(event) => {
              if (
                !isModalSurface ||
                closeDisabled ||
                (registry !== null && registry.isShelfPointerDown(event.detail.originalEvent))
              ) {
                event.preventDefault()
              }
            }}
            onInteractOutside={(event) => {
              if (
                !isModalSurface ||
                closeDisabled ||
                (registry !== null && registry.isShelfPointerDown(event.detail.originalEvent))
              ) {
                event.preventDefault()
              }
            }}
          >
            <ModalShell
              title={<DialogTitle className="helmx-modal-title">{title}</DialogTitle>}
              icon={icon}
              titleExtra={titleExtra}
              description={
                hasDescription ? (
                  <DialogDescription className="helmx-modal-desc">{description}</DialogDescription>
                ) : undefined
              }
              headerActions={headerActions}
              windowControls={windowControls}
              toolbar={toolbar}
              close={
                <IconButton
                  icon="x"
                  size="sm"
                  label={closeLabel}
                  disabled={closeDisabled}
                  onClick={() => {
                    if (!closeDisabled) onClose()
                  }}
                />
              }
              flushBody={flushBody}
              bodyClassName={bodyClassName}
              footer={footer}
            >
              {children}
            </ModalShell>
          </DialogContent>
        </DockableFrameWrapper>
      </DialogPortal>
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
    title,
    icon,
    titleExtra,
    description,
    size = 'md',
    flushBody = false,
    headerActions,
    toolbar,
    footer,
    closeDisabled = false,
    closeLabel = t(uiCopy.close),
    inline,
    className,
    overlayClassName,
    bodyClassName,
    'aria-label': ariaLabel,
    onOpenAutoFocus,
    onCloseAutoFocus,
    onEscapeKeyDown,
    children,
  } = props

  const hasDescription = hasRenderable(description)

  return (
    <Dialog
      open={open}
      inline={inline}
      onOpenChange={(isOpen) => {
        if (!isOpen && !closeDisabled) onClose()
      }}
    >
      <DialogPortal inline={inline}>
        <DialogOverlay
          className={joinClass(
            'helmx-modal-backdrop',
            size === 'fullscreen' ? 'helmx-modal-backdrop-fullscreen' : undefined,
            overlayClassName,
          )}
        >
          <DialogContent
            ref={contentRef}
            tabIndex={-1}
            className={joinClass('helmx-modal', SIZE_CLASS[size], className)}
            aria-label={ariaLabel}
            {...(hasDescription ? {} : { 'aria-describedby': undefined })}
            onOpenAutoFocus={(event) => {
              if (onOpenAutoFocus !== undefined) {
                onOpenAutoFocus(event)
                return
              }
              event.preventDefault()
              contentRef.current?.focus({ preventScroll: true })
            }}
            onCloseAutoFocus={onCloseAutoFocus}
            onEscapeKeyDown={(event) => {
              if (isImeComposingEvent(event) || closeDisabled) {
                event.preventDefault()
                return
              }
              onEscapeKeyDown?.(event)
            }}
            onPointerDownOutside={(event) => {
              if (closeDisabled) event.preventDefault()
            }}
            onInteractOutside={(event) => {
              if (closeDisabled) event.preventDefault()
            }}
          >
            <ModalShell
              title={<DialogTitle className="helmx-modal-title">{title}</DialogTitle>}
              icon={icon}
              titleExtra={titleExtra}
              description={
                hasDescription ? (
                  <DialogDescription className="helmx-modal-desc">{description}</DialogDescription>
                ) : undefined
              }
              headerActions={headerActions}
              toolbar={toolbar}
              close={
                <DialogClose asChild>
                  <IconButton icon="x" size="sm" label={closeLabel} disabled={closeDisabled} />
                </DialogClose>
              }
              flushBody={flushBody}
              bodyClassName={bodyClassName}
              footer={footer}
            >
              {children}
            </ModalShell>
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
}

/**
 * Centered & optionally dockable modal shell over the canonical `.helmx-modal*`
 * host vocabulary: header (icon + title/titleExtra + optional description +
 * headerActions + window controls + close), scrollable body (or flush body),
 * and optional footer.
 */
export function ModalDialog(props: ModalDialogProps): ReactNode {
  return (
    <FieldContext.Provider value={null}>
      {props.dockable === true ? (
        <DockableModalDialog {...props} />
      ) : (
        <StandardModalDialog {...props} />
      )}
    </FieldContext.Provider>
  )
}
