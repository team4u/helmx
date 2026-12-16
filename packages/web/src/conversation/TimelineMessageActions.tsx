/**
 * Historical message `...` menu. The visible trigger and the long-press / right-click point menu render the
 * exact same items (HIG context-menu alias); only one of them is open at a time.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuPortal, DropdownMenuTrigger, HelmxIcon, IconButton, PointDropdownMenu, type PointDropdownMenuBindingProps } from '@helmx/ui'

export interface TimelineMessageActionsProps {
  /** Accessible name of the trigger button and of both menus. */
  label: string
  items: ReactNode
  /** Horizontal edge of the trigger the menu aligns to. */
  align?: 'start' | 'end'
  /** Present only when the long-press / context-menu alias is active for this message. */
  contextMenu?: PointDropdownMenuBindingProps
}

export function TimelineMessageActions({ label, items, align = 'end', contextMenu }: TimelineMessageActionsProps) {
  const [buttonOpen, setButtonOpen] = useState(false)
  const contextMenuOpen = contextMenu !== undefined && contextMenu.point !== null
  useEffect(() => { if (contextMenuOpen) setButtonOpen(false) }, [contextMenuOpen])

  return (
    <>
      <DropdownMenu open={buttonOpen && !contextMenuOpen} onOpenChange={(next) => { if (next) contextMenu?.onClose(); setButtonOpen(next) }}>
        <DropdownMenuTrigger asChild>
          <IconButton className="msg-more-trigger" variant="ghost" size="xs" icon={<HelmxIcon name="more" size={13} />} label={label} />
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent className="pane-more-popover msg-more-popover" aria-label={label} side="top" align={align} sideOffset={4}>{items}</DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
      {contextMenu !== undefined ? <PointDropdownMenu {...contextMenu} className="pane-more-popover msg-more-popover" aria-label={label}>{items}</PointDropdownMenu> : null}
    </>
  )
}
