import { isConversationArchived, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { coreRpc } from '../lib/api.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import { readGroupDirectory } from '../lib/conversation-directory.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { usePaneHost } from '../shell/pane-host.js'

export function canLinkAssistant(c?: ConversationSummary) {
  return c !== undefined && !c.hasGroupMembership && c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c)
}

export function canUseAssistant(s: HelmxZustandState, id: number, verified?: ConversationSummary) {
  if (verified && (verified.id !== id || !canLinkAssistant(verified))) return false
  if (!canLinkAssistant(s.summaryById.get(id) ?? verified)) return false
  for (const { pluginId, spec } of s.groupedUi.sidebarItems) {
    if (!spec.conversationGroups) continue
    const directory = readGroupDirectory(s.live.pluginDocs[`${pluginId}/${spec.conversationGroups.doc}`])
    if (!directory || directory.byConversation.has(id)) return false
  }
  return true
}

/** A newly created draft may have changed ownership in another window before SSE catches up. */
export async function assertAssistantTarget(store: HelmxExternalStore | null, id: number, t: WebMessageTranslator) {
  const summary = await coreRpc.call('conversations.get', { conversationId: id, view: 'summary' })
  if (!store || !summary || !canUseAssistant(store.zustand.getState(), id, summary)) {
    throw new Error(`#${id} · ${t('shell.assistant.unavailable')}`)
  }
}

/** Reuse the actual conversation window and its draft. A floating or split editor keeps ownership. */
export function useAssistantWindow(active: boolean) {
  const { placements } = usePaneHost()
  return useHelmxSelector(s => {
    const id = active && s.prefs.uiPreferences.assistantConversationId
    if (!id || !canUseAssistant(s, id) || placements.has(`c/${id}`)) return null
    if (s.nav.rightStage.tabs.some(tab => tab.kind === 'conversation' && tab.conversationId === id)) return null
    return id
  })
}
