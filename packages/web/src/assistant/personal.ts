import { isConversationArchived, type ConversationSummary } from '@helmx/protocol/browser'
import { readGroupDirectory } from '../lib/conversation-directory.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { usePaneHost } from '../shell/pane-host.js'

export function canLinkAssistant(c?: ConversationSummary) {
  return c !== undefined && c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c)
}

/** Reuse the actual conversation window and its draft. A floating or split editor keeps ownership. */
export function useAssistantWindow(active: boolean) {
  const { placements } = usePaneHost()
  return useHelmxSelector(s => {
    const id = active && s.prefs.uiPreferences.assistantConversationId
    if (!id || !canLinkAssistant(s.summaryById.get(id)) || placements.has(`c/${id}`)) return null
    if (s.nav.rightStage.tabs.some(tab => tab.kind === 'conversation' && tab.conversationId === id)) return null
    for (const { pluginId, spec } of s.groupedUi.sidebarItems) {
      if (!spec.conversationGroups) continue
      const directory = readGroupDirectory(s.live.pluginDocs[`${pluginId}/${spec.conversationGroups.doc}`])
      if (!directory || directory.byConversation.has(id)) return null
    }
    return id
  })
}
