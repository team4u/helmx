import React from 'react'
import * as RadixAlertDialog from '@radix-ui/react-alert-dialog'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { Button } from './Button.js'
import {
  AlertDialogRoot, AlertDialogPortal, AlertDialogTitle, AlertDialogDescription, AlertDialogOverlay,
  AlertDialogContent as Content, ModalShell, type DialogFrameOptions,
} from './DialogFrame.js'

export interface AlertDialogProps extends RadixAlertDialog.AlertDialogProps, DialogFrameOptions {}
export interface AlertDialogPortalProps extends RadixAlertDialog.AlertDialogPortalProps { inline?: boolean }
export interface AlertDialogOverlayProps extends RadixAlertDialog.AlertDialogOverlayProps {}
export interface AlertDialogContentProps extends RadixAlertDialog.AlertDialogContentProps {}
export interface AlertDialogTitleProps extends RadixAlertDialog.AlertDialogTitleProps {}
export interface AlertDialogDescriptionProps extends RadixAlertDialog.AlertDialogDescriptionProps {}
export { AlertDialogPortal, AlertDialogOverlay, AlertDialogTitle, AlertDialogDescription }
export const AlertDialogContent: typeof RadixAlertDialog.Content = Content

export interface AlertDialogActionProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Action> {}
export const AlertDialogAction: React.ForwardRefExoticComponent<AlertDialogActionProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Action
export interface AlertDialogCancelProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Cancel> {}
export const AlertDialogCancel: React.ForwardRefExoticComponent<AlertDialogCancelProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Cancel
export interface AlertDialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixAlertDialog.Trigger> {}
export const AlertDialogTrigger: React.ForwardRefExoticComponent<AlertDialogTriggerProps & React.RefAttributes<HTMLButtonElement>> = RadixAlertDialog.Trigger

const parts = {
  Root: RadixAlertDialog.Root,
  Portal: AlertDialogPortal,
  Overlay: AlertDialogOverlay,
  Content: AlertDialogContent,
  Title: AlertDialogTitle,
  Description: AlertDialogDescription,
  Action: AlertDialogAction,
  Cancel: AlertDialogCancel,
  Trigger: AlertDialogTrigger,
}
export const AlertDialog = Object.assign<(props: AlertDialogProps) => React.JSX.Element, typeof parts>(AlertDialogRoot, parts)

export interface ConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  confirmText?: string
  confirmDisabled?: boolean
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
  confirmDisabled,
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
                      pending={pending} disabled={confirmDisabled}
                      onClick={() => { if (!pending && !confirmDisabled) onConfirm() }}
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
