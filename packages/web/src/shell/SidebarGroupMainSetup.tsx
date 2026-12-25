import { PluginSlot } from '@helmx/plugin-client'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import type { SidebarScope } from '../overview/sidebar-conversation-groups.js'

export function SidebarGroupMainSetup({ scope, onNavigate }: { scope: SidebarScope; onNavigate?: () => void }) {
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  return <PluginSlot key={scope.group.id} ownerPluginId={scope.directory.pluginId} name="group-main-setup" mode="single"
    slotProps={{ groupId: scope.group.id, mobile, onNavigate }} />
}
