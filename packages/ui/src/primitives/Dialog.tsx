import React from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import {
  DialogFrameContent, DialogFrameDescription, DialogFrameOverlay, DialogFramePortal, DialogFrameRoot, DialogFrameTitle,
  type DialogFrameOptions,
} from './DialogFrame.js'

export interface DialogProps extends RadixDialog.DialogProps, DialogFrameOptions {
  /** Override whether this dialog occupies a modal z-index slot in `overlayStack`. */
  overlayActive?: boolean
}

export function Dialog({ overlayActive, ...props }: DialogProps) {
  return <DialogFrameRoot Root={RadixDialog.Root} overlayActive={overlayActive} props={props} />
}

export interface DialogPortalProps extends RadixDialog.DialogPortalProps {
  inline?: boolean
}

export function DialogPortal(props: DialogPortalProps) {
  return <DialogFramePortal Portal={RadixDialog.Portal} props={props} />
}

export interface DialogOverlayProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Overlay> {}
export const DialogOverlay = React.forwardRef<HTMLDivElement, DialogOverlayProps>(function DialogOverlay(props, ref) {
  return <DialogFrameOverlay {...props} ref={ref} Overlay={RadixDialog.Overlay} />
})

export interface DialogContentProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Content> {}
export const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(function DialogContent(props, ref) {
  return <DialogFrameContent {...props} ref={ref} Content={RadixDialog.Content} alert={false} />
})

export interface DialogTitleProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Title> {}
export const DialogTitle = React.forwardRef<HTMLHeadingElement, DialogTitleProps>(function DialogTitle(props, ref) {
  return <DialogFrameTitle {...props} ref={ref} Title={RadixDialog.Title} />
})

export interface DialogDescriptionProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Description> {}
export const DialogDescription = React.forwardRef<HTMLParagraphElement, DialogDescriptionProps>(function DialogDescription(props, ref) {
  return <DialogFrameDescription {...props} ref={ref} Description={RadixDialog.Description} />
})

export interface DialogCloseProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Close> {}
export const DialogClose: React.ForwardRefExoticComponent<DialogCloseProps & React.RefAttributes<HTMLButtonElement>> = RadixDialog.Close
export interface DialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Trigger> {}
export const DialogTrigger: React.ForwardRefExoticComponent<DialogTriggerProps & React.RefAttributes<HTMLButtonElement>> = RadixDialog.Trigger

Dialog.Root = RadixDialog.Root
Dialog.Portal = DialogPortal
Dialog.Overlay = DialogOverlay
Dialog.Content = DialogContent
Dialog.Title = DialogTitle
Dialog.Description = DialogDescription
Dialog.Close = DialogClose
Dialog.Trigger = DialogTrigger
