/**
 * Radix UI AlertDialog wrapper family (confirm / alert dialogs, host + plugin
 * shared): same contract as the Dialog family of this package —
 * - WAI-ARIA alertdialog semantics (role="alertdialog"), outside interaction
 *   blocking, Escape handling and focus trapping included;
 * - overlay layering through the shared OverlayLayerContext (stacked dialogs
 *   never z-fight);
 * - SSR / renderToString compatibility via the inline flag (and the automatic
 *   Node-environment inline default of AlertDialogPortal);
 * - the single canonical `.helmx-modal*` vocabulary (backdrop / surface /
 *   title) shared with `ModalDialog`;
 * - ConfirmDialog: the minimal high-level double-confirm composition over the
 *   shared `ModalShell` skeleton and the `Button` primitive, with default
 *   confirm / cancel copy resolving from the shared UI locale.
 *
 * This file only exports components and TS types (Fast Refresh friendly).
 */
import React from 'react'
import * as RadixAlertDialog from '@radix-ui/react-alert-dialog'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import {
  isImeComposingEvent,
  OverlayLayerContext,
  useDialogFocusReturn,
  useOverlayLayer,
} from './primitive-helpers.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'
import { Button } from './Button.js'
import { ModalShell } from './ModalShell.js'

const AlertDialogInlineContext = React.createContext<boolean>(false)

export interface AlertDialogProps extends RadixAlertDialog.AlertDialogProps {
  /**
   * Force inline rendering (skip the DOM portal). Defaults to inline output in
   * SSR / node test environments (renderToString) so the snapshot is never an
   * empty string.
   */
  inline?: boolean
}

/**
 * Radix UI AlertDialog root wrapper:
 * - WAI-ARIA confirm/alert dialog state management (role="alertdialog");
 * - blocks outside interaction, Escape handling and focus trapping included;
 * - supports the inline flag for SSR / renderToString compatibility.
 */
export function AlertDialog({ inline = false, children, open, defaultOpen, onOpenChange, ...props }: AlertDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen ?? false)
  const isOpen = open ?? uncontrolledOpen
  const layer = useOverlayLayer(isOpen)
  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (open === undefined) setUncontrolledOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }, [open, onOpenChange])

  return (
    <AlertDialogInlineContext.Provider value={inline}>
      <RadixAlertDialog.Root
        {...props}
        {...(open === undefined ? { defaultOpen } : { open })}
        onOpenChange={handleOpenChange}
      >
        <OverlayLayerContext.Provider value={layer}>{children}</OverlayLayerContext.Provider>
      </RadixAlertDialog.Root>
    </AlertDialogInlineContext.Provider>
  )
}

export interface AlertDialogPortalProps extends RadixAlertDialog.AlertDialogPortalProps {
  /** Explicitly render inline (do not mount into document.body). */
  inline?: boolean
}

/**
 * Confirm dialog Portal wrapper:
 * serves both browser DOM and SSR / node:test (renderToString) environments.
 * In SSR / pure Node (typeof window === 'undefined') or with inline set it
 * outputs children directly so renderToString can assert the inner HTML.
 */
export function AlertDialogPortal({ inline, children, ...props }: AlertDialogPortalProps) {
  const contextInline = React.useContext(AlertDialogInlineContext)
  if (inline || contextInline || typeof window === 'undefined') {
    return <>{children}</>
  }
  return <RadixAlertDialog.Portal {...props}>{children}</RadixAlertDialog.Portal>
}

export interface AlertDialogOverlayProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Overlay> {}

/**
 * Confirm dialog overlay:
 * binds the canonical .helmx-modal-backdrop style by default; custom class
 * names and full-screen overrides are supported.
 */
export const AlertDialogOverlay = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Overlay>,
  AlertDialogOverlayProps
>(function AlertDialogOverlay({ className, style, ...props }, ref) {
  const layer = React.useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const layeredStyle = layer === null
    ? style
    : ({ ...style, zIndex: layer.overlayZIndex, '--dialog-layer-z': layer.overlayZIndex } as React.CSSProperties)
  return (
    <RadixAlertDialog.Overlay
      ref={ref}
      data-plugin-id={pluginScopeId}
      className={className ?? 'helmx-modal-backdrop'}
      style={layeredStyle}
      {...props}
    />
  )
})

export interface AlertDialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Content> {}

/**
 * Confirm dialog content container:
 * binds the canonical .helmx-modal style by default and carries
 * role="alertdialog" plus aria-modal="true" semantics natively.
 */
export const AlertDialogContent = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Content>,
  AlertDialogContentProps
>(function AlertDialogContent({
  className,
  style,
  tabIndex,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  ...props
}, ref) {
  const layer = React.useContext(OverlayLayerContext)
  const pluginScopeId = useUiScopeId()
  const contentRef = React.useRef<React.ComponentRef<typeof RadixAlertDialog.Content> | null>(null)
  const focusReturn = useDialogFocusReturn({
    onOpenAutoFocus,
    onCloseAutoFocus,
    focusContainerOnOpen: false,
    contentRef,
  })
  const assignContentRef = React.useCallback(
    (node: React.ComponentRef<typeof RadixAlertDialog.Content> | null) => {
      contentRef.current = node
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref !== null) {
        ;(ref as React.MutableRefObject<React.ComponentRef<typeof RadixAlertDialog.Content> | null>).current = node
      }
    },
    [ref],
  )
  const layeredStyle = layer === null
    ? style
    : ({ ...style, zIndex: layer.contentZIndex, '--dialog-layer-z': layer.contentZIndex } as React.CSSProperties)
  return (
    <RadixAlertDialog.Content
      ref={assignContentRef}
      tabIndex={tabIndex ?? -1}
      data-plugin-id={pluginScopeId}
      className={className ?? 'helmx-modal'}
      style={layeredStyle}
      onOpenAutoFocus={focusReturn.onOpenAutoFocus}
      onCloseAutoFocus={focusReturn.onCloseAutoFocus}
      onEscapeKeyDown={(event) => {
        if (isImeComposingEvent(event)) {
          event.preventDefault()
          return
        }
        onEscapeKeyDown?.(event)
      }}
      {...props}
    />
  )
})

export interface AlertDialogTitleProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Title> {}

/**
 * Confirm dialog title:
 * binds the canonical .helmx-modal-title by default, clears the default margin
 * and is associated automatically via aria-labelledby.
 */
export const AlertDialogTitle = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Title>,
  AlertDialogTitleProps
>(function AlertDialogTitle({ className, style, ...props }, ref) {
  return (
    <RadixAlertDialog.Title
      ref={ref}
      className={className ?? 'helmx-modal-title'}
      style={{ margin: 0, ...style }}
      {...props}
    />
  )
})

export interface AlertDialogDescriptionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Description> {}

/**
 * Confirm dialog description text:
 * associated automatically via aria-describedby for screen readers.
 */
export const AlertDialogDescription = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Description>,
  AlertDialogDescriptionProps
>(function AlertDialogDescription({ className, style, ...props }, ref) {
  return (
    <RadixAlertDialog.Description
      ref={ref}
      className={className}
      style={{ margin: 0, ...style }}
      {...props}
    />
  )
})

export interface AlertDialogActionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Action> {}

/**
 * Confirm dialog action button:
 * pair with asChild to delegate the confirm interaction to a concrete button
 * element.
 */
export const AlertDialogAction = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Action>,
  AlertDialogActionProps
>(function AlertDialogAction(props, ref) {
  return <RadixAlertDialog.Action ref={ref} {...props} />
})

export interface AlertDialogCancelProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Cancel> {}

/**
 * Confirm dialog cancel button:
 * pair with asChild to delegate the cancel interaction to a concrete button
 * element.
 */
export const AlertDialogCancel = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Cancel>,
  AlertDialogCancelProps
>(function AlertDialogCancel(props, ref) {
  return <RadixAlertDialog.Cancel ref={ref} {...props} />
})

export interface AlertDialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Trigger> {}

/**
 * Confirm dialog trigger button.
 */
export const AlertDialogTrigger = React.forwardRef<
  React.ComponentRef<typeof RadixAlertDialog.Trigger>,
  AlertDialogTriggerProps
>(function AlertDialogTrigger(props, ref) {
  return <RadixAlertDialog.Trigger ref={ref} {...props} />
})

// Compound property mounting for AlertDialog.Content / AlertDialog.Root style usage
AlertDialog.Root = RadixAlertDialog.Root
AlertDialog.Portal = AlertDialogPortal
AlertDialog.Overlay = AlertDialogOverlay
AlertDialog.Content = AlertDialogContent
AlertDialog.Title = AlertDialogTitle
AlertDialog.Description = AlertDialogDescription
AlertDialog.Action = AlertDialogAction
AlertDialog.Cancel = AlertDialogCancel
AlertDialog.Trigger = AlertDialogTrigger

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
  /** Disables action buttons while an async confirmation action is in flight. */
  pending?: boolean
  onConfirm: () => void
  onCancel?: () => void
  inline?: boolean
  /** Optional extra class name merged onto the `.helmx-modal` AlertDialogContent container. */
  contentClassName?: string
  /** Optional custom content rendered below description inside the dialog body. */
  children?: React.ReactNode
}

/**
 * Minimal high-level double-confirm composition: the shared `ModalShell`
 * skeleton over the canonical helmx-modal-* vocabulary (`size`-equivalent
 * `helmx-modal-sm`, 440px) on a Radix `AlertDialogContent` (role="alertdialog"),
 * no header close button — dismissal is owned by the footer cancel / confirm
 * `Button`s (danger confirms use `variant="danger"`, cancel uses `ghost`).
 * `pending` disables both buttons, blocks Escape / outside dismissal and shows
 * the confirm button's busy spinner. Default confirm/cancel copy resolves from
 * the shared UI locale (explicit confirmText/cancelText props win).
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText,
  danger = false,
  pending = false,
  onConfirm,
  onCancel,
  inline,
  contentClassName,
  children,
}: ConfirmDialogProps) {
  const t = useUiTranslator()
  const resolvedConfirmText = confirmText ?? t(uiCopy.confirm)
  const resolvedCancelText = cancelText ?? t(uiCopy.cancel)
  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (pending && !nextOpen) return
    onOpenChange(nextOpen)
  }, [pending, onOpenChange])
  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange} inline={inline}>
      <AlertDialogPortal inline={inline}>
        <AlertDialogOverlay>
          <AlertDialogContent
            className={joinClass('helmx-modal', 'helmx-modal-sm', contentClassName)}
            onEscapeKeyDown={(event) => {
              if (pending) {
                event.preventDefault()
                return
              }
              onCancel?.()
            }}
          >
            <ModalShell
              title={<AlertDialogTitle>{title}</AlertDialogTitle>}
              bodyClassName="helmx-modal-body-confirm"
              footer={
                <>
                  <AlertDialogCancel asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() => {
                        if (!pending) onCancel?.()
                      }}
                    >
                      {resolvedCancelText}
                    </Button>
                  </AlertDialogCancel>
                  <AlertDialogAction asChild>
                    <Button
                      variant={danger ? 'danger' : 'primary'}
                      size="sm"
                      pending={pending}
                      onClick={() => {
                        if (!pending) onConfirm()
                      }}
                    >
                      {resolvedConfirmText}
                    </Button>
                  </AlertDialogAction>
                </>
              }
            >
              {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
              {children}
            </ModalShell>
          </AlertDialogContent>
        </AlertDialogOverlay>
      </AlertDialogPortal>
    </AlertDialog>
  )
}
