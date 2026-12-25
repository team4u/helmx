import { Fragment } from 'react'
import type { ConversationMenuItem } from '@helmx/protocol/browser'
import { DropdownMenuItem, DropdownMenuSeparator } from '@helmx/ui'

export function ConversationMenuGroups({ groups, disabled, onSelect }: {
  groups?: readonly (readonly ConversationMenuItem[])[]
  disabled?: boolean
  onSelect: (item: ConversationMenuItem) => void
}) {
  return groups?.map((items, index) => items.length > 0 && (
    <Fragment key={index}>
      <DropdownMenuSeparator />
      {items.map(item => (
        <DropdownMenuItem key={item.id} icon={item.icon} disabled={item.disabled || disabled} onSelect={() => onSelect(item)}>
          {item.label}
        </DropdownMenuItem>
      ))}
    </Fragment>
  ))
}
