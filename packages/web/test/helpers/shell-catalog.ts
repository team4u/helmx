import type { ConversationSummary, PluginUiContribution, Profile, ScreenSpec, SidebarItemSpec } from '@helmx/protocol/browser'
import { makeConversation } from './fixtures.js'

export const zhShellProfiles = () => [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]

export function shellConversation(input: Partial<ConversationSummary> & { id: number }) {
  const time = input.id * 1000
  return makeConversation({
    title: `会话 ${input.id}`, model: 'zhipu/glm-4.6', completionSeq: 1, createdAt: time, updatedAt: time, ...input,
  })
}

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

export function notesLibrary(pluginId: string, module: string) {
  const contributions = screenNavPair(pluginId, 'library', 'notes-nav', { en: 'Notes', 'zh-CN': '笔记' }, {
    icon: 'book-open', client: { module, export: 'NotesScreen' },
    workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' },
  }, { order: 5, quickEntry: true })
  const target = (path?: string) => ({
    kind: 'screen' as const, pluginId, screenId: 'library', ...(path ? { params: { vault: 'default', path } } : {}),
  })
  return { contributions, target }
}
