import { useWindowHeader } from './window-viewport.js'
import React, { type CSSProperties, type ReactNode } from 'react'
import type * as RadixDialog from '@radix-ui/react-dialog'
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
  useRegisterFloatingLayer,
} from './primitive-helpers.js'

const DialogInlineContext = React.createContext<boolean>(false)
const DialogCloseWatcherContext = React.createContext<boolean>(false)
const DialogContentRefContext = React.createContext<((content: HTMLElement | null) => void) | null>(null)

function isInsideElement(container: HTMLElement | null, target: EventTarget | null): boolean {
  return container !== null && target instanceof Node && container.contains(target)
}

function isExemptOutsideTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const popper = target.closest('[data-radix-popper-content-wrapper]')
  return popper !== null && isNonTooltipPopper(popper)
}

function shouldExemptOutsideEvent(
  container: HTMLElement | null,
  event: { target: EventTarget | null; detail: { originalEvent: Event } },
): boolean {
  const orig = event.detail.originalEvent.target
  return (
    isExemptOutsideTarget(event.target) ||
    isExemptOutsideTarget(orig) ||
    isInsideElement(container, event.target) ||
    isInsideElement(container, orig)
  )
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

export function DialogFrameRoot({ Root, overlayActive, props }: {
  Root: React.FC<RadixDialog.DialogProps>
  overlayActive?: boolean
  props: RadixDialog.DialogProps & DialogFrameOptions
}) {
  const { inline = false, closeWatcher = true, open, defaultOpen, onOpenChange, children, ...restProps } = props
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const isOverlayOpen = overlayActive ?? (open ?? uncontrolledOpen)
  const [layer, setContent] = useOverlayLayer(isOverlayOpen)
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (open === undefined) setUncontrolledOpen(nextOpen)
      onOpenChange?.(nextOpen)
    },
    [open, onOpenChange],
  )
  return (
    <DialogInlineContext.Provider value={inline}>
      <DialogCloseWatcherContext.Provider value={closeWatcher && isOverlayOpen}>
        <Root {...restProps} {...(open === undefined ? { defaultOpen } : { open })} onOpenChange={handleOpenChange}>
          <DialogContentRefContext.Provider value={setContent}>
            <OverlayLayerContext.Provider value={layer}>{children}</OverlayLayerContext.Provider>
          </DialogContentRefContext.Provider>
        </Root>
      </DialogCloseWatcherContext.Provider>
    </DialogInlineContext.Provider>
  )
}

export function DialogFramePortal({ Portal, props }: {
  Portal: React.FC<RadixDialog.DialogPortalProps>
  props: RadixDialog.DialogPortalProps & { inline?: boolean }
}) {
  const { inline, children, ...restProps } = props
  const contextInline = React.useContext(DialogInlineContext)
  if (inline || contextInline || typeof window === 'undefined') return <>{children}</>
  // A portalled dialog opens a new overlay surface. Its layers must escape the parent host.
  return (
    <FloatingPortalContainerContext.Provider value={null}>
      <Portal {...restProps}>{children}</Portal>
    </FloatingPortalContainerContext.Provider>
  )
}

export function DialogFrameTitle({ Title, className, style, ...props }: React.ComponentPropsWithRef<typeof RadixDialog.Title> & {
  Title: typeof RadixDialog.Title
}) {
  return <Title className={className ?? 'helmx-modal-title'} style={{ margin: 0, ...style }} {...props} />
}

export function DialogFrameDescription({ Description, style, ...props }: React.ComponentPropsWithRef<typeof RadixDialog.Description> & {
  Description: typeof RadixDialog.Description
}) {
  return <Description style={{ margin: 0, ...style }} {...props} />
}

export const DialogFrameOverlay = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof RadixDialog.Overlay> & {
  Overlay: typeof RadixDialog.Overlay
}>(function DialogFrameOverlay({ Overlay, className, style, ...restProps }, ref) {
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

export const DialogFrameContent = React.forwardRef<HTMLDivElement, React.ComponentPropsWithoutRef<typeof RadixDialog.Content> & {
  Content: typeof RadixDialog.Content
  alert?: boolean
}>(function DialogFrameContent({
  Content, alert = false, className, style, tabIndex, onOpenAutoFocus, onCloseAutoFocus,
  onEscapeKeyDown, onPointerDownOutside, onInteractOutside, ...restProps
}, ref) {
  const layer = React.useContext(OverlayLayerContext)
  const closeWatcherActive = React.useContext(DialogCloseWatcherContext)
  const setOverlayContent = React.useContext(DialogContentRefContext)
  const pluginScopeId = useUiScopeId()
  const contentRef = React.useRef<HTMLDivElement | null>(null)
  const focusReturn = useDialogFocusReturn({ onOpenAutoFocus, onCloseAutoFocus, focusContainerOnOpen: !alert, contentRef })
  useRegisterFloatingLayer(contentRef)
  useCloseWatcher(closeWatcherActive, () => { dispatchCloseWatcherEscape(contentRef.current) })
  const attach = useMergedRef(contentRef, setOverlayContent, ref)
  const outsideProps: Pick<RadixDialog.DialogContentProps, 'onPointerDownOutside' | 'onInteractOutside'> = alert ? {} : {
    onPointerDownOutside(event) {
      if (shouldExemptOutsideEvent(contentRef.current, event)) event.preventDefault()
      onPointerDownOutside?.(event)
    },
    onInteractOutside(event) {
      if (shouldExemptOutsideEvent(contentRef.current, event)) event.preventDefault()
      onInteractOutside?.(event)
    },
  }
  return (
    <Content
      ref={attach}
      tabIndex={tabIndex ?? -1}
      data-plugin-id={pluginScopeId}
      className={className ?? 'helmx-modal'}
      style={layeredZStyle(style, layer?.contentZIndex)}
      onOpenAutoFocus={focusReturn.onOpenAutoFocus}
      onCloseAutoFocus={focusReturn.onCloseAutoFocus}
      onEscapeKeyDown={(event: KeyboardEvent) => {
        if (isImeComposingEvent(event)) {
          event.preventDefault()
          return
        }
        onEscapeKeyDown?.(event)
      }}
      {...outsideProps}
      {...restProps}
    />
  )
})

export interface ModalShellProps {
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
  const renderedIcon =
    typeof icon === 'string'
      ? icon !== ''
        ? <HelmxIcon name={icon} size={15} />
        : null
      : hasRenderable(icon)
        ? icon
        : null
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
          hasDetails ? 'helmx-modal-header-has-desc' : undefined,
          hasHeaderTools ? 'helmx-modal-header-has-tools' : undefined,
          hasHeaderChrome ? 'helmx-modal-header-has-actions' : undefined,
        )}
      >
        <div className="helmx-modal-header-main">
          {renderedIcon !== null && (
            <span className="helmx-modal-icon" aria-hidden="true">
              {renderedIcon}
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
        <div className={joinClass('helmx-modal-body', flushBody ? 'helmx-modal-body-flush' : undefined, bodyClassName)}>
          {children}
        </div>
      )}
      {hasRenderable(footer) && <div className="helmx-modal-footer">{footer}</div>}
    </>
  )
}
