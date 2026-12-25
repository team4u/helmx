import React from 'react'
import * as RadixAlertDialog from '@radix-ui/react-alert-dialog'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { Button } from './Button.js'
import {
  DialogFrameContent, DialogFrameDescription, DialogFrameOverlay, DialogFramePortal, DialogFrameRoot, DialogFrameTitle,
  ModalShell, type DialogFrameOptions,
} from './DialogFrame.js'

export interface AlertDialogProps extends RadixAlertDialog.AlertDialogProps, DialogFrameOptions {}

export function AlertDialog(props: AlertDialogProps) {
  return <DialogFrameRoot Root={RadixAlertDialog.Root} props={props} />
}

export interface AlertDialogPortalProps extends RadixAlertDialog.AlertDialogPortalProps {
  inline?: boolean
}

export function AlertDialogPortal(props: AlertDialogPortalProps) {
  return <DialogFramePortal Portal={RadixAlertDialog.Portal} props={props} />
}

export interface AlertDialogOverlayProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Overlay> {}
export const AlertDialogOverlay = React.forwardRef<HTMLDivElement, AlertDialogOverlayProps>(function AlertDialogOverlay(props, ref) {
  return <DialogFrameOverlay {...props} ref={ref} Overlay={RadixAlertDialog.Overlay} />
})

export interface AlertDialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Content> {}
export const AlertDialogContent = React.forwardRef<HTMLDivElement, AlertDialogContentProps>(function AlertDialogContent(props, ref) {
  return <DialogFrameContent {...props} ref={ref} Content={RadixAlertDialog.Content} alert />
})

export interface AlertDialogTitleProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Title> {}
export const AlertDialogTitle = React.forwardRef<HTMLHeadingElement, AlertDialogTitleProps>(function AlertDialogTitle(props, ref) {
  return <DialogFrameTitle {...props} ref={ref} Title={RadixAlertDialog.Title} />
})

export interface AlertDialogDescriptionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Description> {}
export const AlertDialogDescription = React.forwardRef<HTMLParagraphElement, AlertDialogDescriptionProps>(function AlertDialogDescription(props, ref) {
  return <DialogFrameDescription {...props} ref={ref} Description={RadixAlertDialog.Description} />
})

export interface AlertDialogActionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Action> {}
export const AlertDialogAction: React.ForwardRefExoticComponent<AlertDialogActionProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Action
export interface AlertDialogCancelProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Cancel> {}
export const AlertDialogCancel: React.ForwardRefExoticComponent<AlertDialogCancelProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Cancel
export interface AlertDialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Trigger> {}
export const AlertDialogTrigger: React.ForwardRefExoticComponent<AlertDialogTriggerProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Trigger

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
  pending?: boolean
  onConfirm: () => void
  onCancel?: () => void
  inline?: boolean
  closeWatcher?: boolean
  contentClassName?: string
  children?: React.ReactNode
}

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
  closeWatcher,
  contentClassName,
  children,
}: ConfirmDialogProps) {
  const t = useUiTranslator()
  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      if (pending && !nextOpen) return
      onOpenChange(nextOpen)
    },
    [pending, onOpenChange],
  )
  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange} inline={inline} closeWatcher={closeWatcher}>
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
                    <Button variant="ghost" size="sm" disabled={pending} onClick={() => { if (!pending) onCancel?.() }}>
                      {cancelText ?? t(uiCopy.cancel)}
                    </Button>
                  </AlertDialogCancel>
                  <AlertDialogAction asChild>
                    <Button
                      variant={danger ? 'danger' : 'primary'}
                      size="sm"
                      pending={pending}
                      onClick={() => { if (!pending) onConfirm() }}
                    >
                      {confirmText ?? t(uiCopy.confirm)}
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
