import type { ComponentPropsWithoutRef, ReactNode } from 'react'

export type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export interface RowHeaderProps {
  headLeading?: ReactNode
  status?: ReactNode
  actions?: ReactNode
  titleTitle?: string
  onSplitOpen?: () => void
  headClassName?: string
  triggerClassName?: string
  triggerProps?: Omit<ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children'> & DataAttributes
  titleClassName?: string
  headMetaClassName?: string
  statusSlotClassName?: string
  actionsClassName?: string
  actionsProps?: Omit<ComponentPropsWithoutRef<'div'>, 'className' | 'children'> & DataAttributes
}

/** Keep header slots off the outer DOM element while preserving native attributes and handlers. */
export function splitRowHeader<T extends RowHeaderProps>({
  headLeading, status, actions, titleTitle, onSplitOpen, headClassName, triggerClassName, triggerProps,
  titleClassName, headMetaClassName, statusSlotClassName, actionsClassName, actionsProps, ...rest
}: T) {
  const header = {
    headLeading, status, actions, titleTitle, onSplitOpen, headClassName, triggerClassName, triggerProps,
    titleClassName, headMetaClassName, statusSlotClassName, actionsClassName, actionsProps,
  }
  return { header, rest }
}
