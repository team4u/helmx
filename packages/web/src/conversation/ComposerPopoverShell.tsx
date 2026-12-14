/**
 * Shared Radix Popover floating shell above `.composer-box` for CommandPopover
 * and CompletionPopover (thin host adapter over `@helmx/ui` `CompletionPopoverShell`).
 */
import type { ReactNode } from 'react'
import { CompletionPopoverShell } from '@helmx/ui'

export interface ComposerPopoverShellProps {
  open: boolean
  anchor: HTMLElement
  inputRef?: { current: HTMLElement | null }
  ariaLabel: string
  onClose: () => void
  children: ReactNode
}

export function ComposerPopoverShell({
  open,
  anchor,
  inputRef,
  ariaLabel,
  onClose,
  children,
}: ComposerPopoverShellProps): ReactNode {
  return (
    <CompletionPopoverShell
      open={open}
      anchor={anchor}
      inputRef={inputRef}
      side="top"
      align="start"
      sideOffset={8}
      className="composer-popover composer-completion-popover"
      ariaLabel={ariaLabel}
      onClose={onClose}
    >
      {children}
    </CompletionPopoverShell>
  )
}
