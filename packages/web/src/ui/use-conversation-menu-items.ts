import { useCallback, useState } from 'react'
import type { ConversationHeaderSlotProps, ConversationMenuItem } from '@helmx/protocol/browser'

export function useConversationMenuItems() {
  const [menuGroups, setMenuGroups] = useState<readonly (readonly ConversationMenuItem[])[]>([])
  const registerMenuItems = useCallback<ConversationHeaderSlotProps['registerMenuItems']>((items) => {
    setMenuGroups(groups => [...groups, items])
    return () => setMenuGroups(groups => groups.filter(group => group !== items))
  }, [])
  return { menuGroups, registerMenuItems }
}
