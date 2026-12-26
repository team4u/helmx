import type { PluginUiContribution, Profile, ScreenSpec, SidebarItemSpec } from '@helmx/protocol/browser'

export const shellProfiles = (): Profile[] => [
  { id: 'assistant', name: 'Personal Assistant' },
  { id: 'coder', name: 'Coder' },
].map(profile => ({ ...profile, description: '', systemPrompt: '', allowedTools: [] }))

// A dot-only fixture deliberately omits countField.
type Badge = NonNullable<SidebarItemSpec['badge']>
type NavOptions = Pick<SidebarItemSpec, 'order' | 'quickEntry'> & { badge?: Badge | Omit<Badge, 'countField'> }

export function screenNavPair(
  pluginId: string, id: string, navId: string, label: { en: string; 'zh-CN': string },
  screen: Pick<ScreenSpec, 'icon' | 'client' | 'workspaceTabs' | 'activity'> = {},
  nav: NavOptions = {},
): PluginUiContribution[] {
  const icon = screen.icon === undefined ? {} : { icon: screen.icon }
  return [
    { pluginId, surface: 'screen', spec: { id, label, ...screen } },
    { pluginId, surface: 'sidebar.item', spec: { id: navId, label, target: `screen:${pluginId}/${id}`, ...icon, ...nav } },
  ]
}
