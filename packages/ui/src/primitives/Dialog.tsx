import React from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import { DialogRoot, DialogPortal, DialogTitle, DialogDescription, DialogOverlay, DialogContent, type DialogFrameOptions } from './DialogFrame.js'

export interface DialogProps extends RadixDialog.DialogProps, DialogFrameOptions {
  /** Override whether this dialog occupies a modal z-index slot in `overlayStack`. */
  overlayActive?: boolean
}
export interface DialogPortalProps extends RadixDialog.DialogPortalProps { inline?: boolean }
export interface DialogOverlayProps extends RadixDialog.DialogOverlayProps {}
export interface DialogContentProps extends RadixDialog.DialogContentProps {}
export interface DialogTitleProps extends RadixDialog.DialogTitleProps {}
export interface DialogDescriptionProps extends RadixDialog.DialogDescriptionProps {}
export { DialogPortal, DialogOverlay, DialogContent, DialogTitle, DialogDescription }

export interface DialogCloseProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Close> {}
export const DialogClose: React.ForwardRefExoticComponent<DialogCloseProps & React.RefAttributes<HTMLButtonElement>> = RadixDialog.Close
export interface DialogTriggerProps extends React.ComponentPropsWithoutRef<typeof RadixDialog.Trigger> {}
export const DialogTrigger: React.ForwardRefExoticComponent<DialogTriggerProps & React.RefAttributes<HTMLButtonElement>> = RadixDialog.Trigger

export const Dialog = Object.assign(DialogRoot, {
  Root: RadixDialog.Root,
  Portal: DialogPortal,
  Overlay: DialogOverlay,
  Content: DialogContent,
  Title: DialogTitle,
  Description: DialogDescription,
  Close: DialogClose,
  Trigger: DialogTrigger,
})
