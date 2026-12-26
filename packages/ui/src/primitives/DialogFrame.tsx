import { useWindowHeader } from './window-viewport.js'
import React, { type CSSProperties, type ReactNode } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import * as RadixAlertDialog from '@radix-ui/react-alert-dialog'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { useMergedRef, hasRenderable } from '../has-renderable.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { dispatchCloseWatcherEscape, isNonTooltipPopper, useCloseWatcher } from './close-watcher.js'
import { FloatingPortalContainerContext } from './floating-portal-container.js'
import {
  isImeComposingEvent,
  OverlayLayerContext,
  useDialogFocusReturn,
  useOverlayLayer,
  useOpenState,
  useRegisterFloatingLayer,
} from './primitive-helpers.js'

const DialogFrameContext = React.createContext<{
  inline: boolean
  closeWatcher: boolean
  setContent: ((content: HTMLElement | null) => void) | null
}>({ inline: false, closeWatcher: false, setContent: null })

function shouldExemptOutsideEvent(
  container: HTMLElement | null,
  event: { target: EventTarget | null; detail: { originalEvent: Event } },
): boolean {
  return [event.target, event.detail.originalEvent.target].some(target => {
    if (target instanceof Node && container?.contains(target)) return true
    const popper = target instanceof Element && target.closest('[data-radix-popper-content-wrapper]')
    return !!popper && isNonTooltipPopper(popper)
  })
}

function layeredZStyle(style: CSSProperties | undefined, z: number | undefined): CSSProperties | undefined {
  return z === undefined ? style : ({ ...style, zIndex: z, '--dialog-layer-z': z } as CSSProperties)
}

export interface DialogFrameOptions {
  /** Force inline rendering (skip DOM portal); automatic under SSR. */
  inline?: boolean
  /** Bind a mobile `CloseWatcher` while open. Disable for URL-hash-driven overlays. */
  closeWatcher?: boolean
}

// Bind each Radix family once. Alert dialogs own outside interactions and the initial cancel focus.
function dialogParts({ Root, Portal, Title, Description, Overlay, Content }: typeof RadixDialog | typeof RadixAlertDialog) {
  const alert = Content === RadixAlertDialog.Content
  function DialogRoot(props: RadixDialog.DialogProps & DialogFrameOptions & { overlayActive?: boolean }) {
    const { overlayActive, inline = false, closeWatcher = true, open, defaultOpen, onOpenChange, children, ...restProps } = props
    const [isOpen, handleOpenChange] = useOpenState({ open, defaultOpen, onOpenChange })
    const isOverlayOpen = overlayActive ?? isOpen
    const [layer, setContent] = useOverlayLayer(isOverlayOpen)
    return (
      <Root {...restProps} open={isOpen} onOpenChange={handleOpenChange}>
        <DialogFrameContext.Provider value={{ inline, closeWatcher: closeWatcher && isOverlayOpen, setContent }}>
          <OverlayLayerContext.Provider value={layer}>{children}</OverlayLayerContext.Provider>
        </DialogFrameContext.Provider>
      </Root>
    )
  }

  function DialogPortal(props: RadixDialog.DialogPortalProps & { inline?: boolean }) {
    const { inline, children, ...restProps } = props
    const contextInline = React.useContext(DialogFrameContext).inline
    if (inline || contextInline || typeof window === 'undefined') return <>{children}</>
    // A portalled dialog opens a new overlay surface. Its layers must escape the parent host.
    return (
      <FloatingPortalContainerContext.Provider value={null}>
        <Portal {...restProps}>{children}</Portal>
      </FloatingPortalContainerContext.Provider>
    )
  }

  const DialogTitle = React.forwardRef<HTMLHeadingElement, RadixDialog.DialogTitleProps>(function DialogTitle({ className, style, ...props }, ref) {
    return <Title ref={ref} className={className ?? 'helmx-modal-title'} style={{ margin: 0, ...style }} {...props} />
  })

  const DialogDescription = React.forwardRef<HTMLParagraphElement, RadixDialog.DialogDescriptionProps>(function DialogDescription({ style, ...props }, ref) {
    return <Description ref={ref} style={{ margin: 0, ...style }} {...props} />
  })

  const DialogOverlay = React.forwardRef<HTMLDivElement, RadixDialog.DialogOverlayProps>(function DialogOverlay({ className, style, ...restProps }, ref) {
    const layer = React.useContext(OverlayLayerContext)
    const pluginScopeId = useUiScopeId()
    return (
      <Overlay
        ref={ref}
        data-plugin-id={pluginScopeId}
        className={className ?? 'helmx-modal-backdrop'}
        style={layeredZStyle(style, layer?.overlayZIndex)}
        {...restProps}
      />
    )
  })

  const DialogContent = React.forwardRef<HTMLDivElement, RadixDialog.DialogContentProps>(function DialogContent({
    className, style, tabIndex, onOpenAutoFocus, onCloseAutoFocus,
    onEscapeKeyDown, onPointerDownOutside, onInteractOutside, ...restProps
  }, ref) {
    const layer = React.useContext(OverlayLayerContext)
    const { closeWatcher, setContent } = React.useContext(DialogFrameContext)
    const pluginScopeId = useUiScopeId()
    const contentRef = React.useRef<HTMLDivElement | null>(null)
    const focusReturn = useDialogFocusReturn({ onOpenAutoFocus, onCloseAutoFocus, focusContainerOnOpen: !alert, contentRef })
    useRegisterFloatingLayer(contentRef)
    useCloseWatcher(closeWatcher, () => { dispatchCloseWatcherEscape(contentRef.current) })
    const attach = useMergedRef(contentRef, setContent, ref)
    type OutsideEvent = Parameters<NonNullable<RadixDialog.DialogContentProps['onInteractOutside']>>[0]
    const outside = <E extends OutsideEvent>(handler?: (event: E) => void) =>
      (event: E) => {
        if (shouldExemptOutsideEvent(contentRef.current, event)) event.preventDefault()
        handler?.(event)
      }
    return (
      <Content
        ref={attach}
        tabIndex={tabIndex ?? -1}
        data-plugin-id={pluginScopeId}
        className={className ?? 'helmx-modal'}
        style={layeredZStyle(style, layer?.contentZIndex)}
        {...focusReturn}
        onEscapeKeyDown={(event: KeyboardEvent) => {
          if (isImeComposingEvent(event)) event.preventDefault()
          else onEscapeKeyDown?.(event)
        }}
        {...(!alert && { onPointerDownOutside: outside(onPointerDownOutside), onInteractOutside: outside(onInteractOutside) })}
        {...restProps}
      />
    )
  })

  return { DialogRoot, DialogPortal, DialogTitle, DialogDescription, DialogOverlay, DialogContent }
}

export const { DialogRoot, DialogPortal, DialogTitle, DialogDescription, DialogOverlay, DialogContent } = dialogParts(RadixDialog)
export const {
  DialogRoot: AlertDialogRoot, DialogPortal: AlertDialogPortal, DialogTitle: AlertDialogTitle,
  DialogDescription: AlertDialogDescription, DialogOverlay: AlertDialogOverlay, DialogContent: AlertDialogContent,
} = dialogParts(RadixAlertDialog)

export interface ModalShellProps {
  /** Also use the bottom sheet for a compact source pane on a wider viewport. */
  sheet?: boolean
  title: ReactNode
  icon?: string | ReactNode
  titleExtra?: ReactNode
  meta?: ReactNode
  description?: ReactNode
  headerDetails?: ReactNode
  headerActions?: ReactNode
  windowControls?: ReactNode
  close?: ReactNode
  toolbar?: ReactNode
  flushBody?: boolean
  bodyClassName?: string
  footer?: ReactNode
  children?: ReactNode
}

export function ModalShell({
  sheet,
  title,
  icon,
  titleExtra,
  meta,
  description,
  headerDetails,
  headerActions,
  windowControls,
  close,
  toolbar,
  flushBody = false,
  bodyClassName,
  footer,
  children,
}: ModalShellProps): ReactNode {
  const hasDetails = hasRenderable(meta) || hasRenderable(description) || hasRenderable(headerDetails)
  const hasHeaderTools = hasRenderable(headerActions)
  const headerRef = useWindowHeader()
  const hasHeaderChrome = hasRenderable(windowControls) || hasRenderable(close)

  return (
    <>
      <div
        ref={headerRef}
        className={joinClass(
          'helmx-modal-header',
          sheet && 'helmx-mobile-sheet-header',
          hasDetails ? 'helmx-modal-header-has-desc' : undefined,
          hasHeaderTools ? 'helmx-modal-header-has-tools' : undefined,
          hasHeaderChrome ? 'helmx-modal-header-has-actions' : undefined,
        )}
      >
        <div className="helmx-modal-header-main">
          {hasRenderable(icon) && (
            <span className="helmx-modal-icon" aria-hidden="true">
              {typeof icon === 'string' ? <HelmxIcon name={icon} size={15} /> : icon}
            </span>
          )}
          <div className="helmx-modal-title-col">
            <div className="helmx-modal-title-row">
              {title}
              {titleExtra}
            </div>
            {hasRenderable(meta) && <div className="helmx-modal-meta mono">{meta}</div>}
            {description}
            {headerDetails}
          </div>
        </div>
        {hasHeaderTools && <div className="helmx-modal-header-tools">{headerActions}</div>}
        {hasHeaderChrome && (
          <div className="helmx-modal-header-actions">
            {windowControls}
            {close}
          </div>
        )}
      </div>
      {hasRenderable(toolbar) && <div className="helmx-modal-toolbar">{toolbar}</div>}
      {hasRenderable(children) && (
        <div className={joinClass('helmx-modal-body', sheet && 'helmx-mobile-sheet-body', flushBody ? 'helmx-modal-body-flush' : undefined, bodyClassName)}>
          {children}
        </div>
      )}
      {hasRenderable(footer) && <div className={joinClass('helmx-modal-footer', sheet && 'helmx-mobile-sheet-footer')}>{footer}</div>}
    </>
  )
}
