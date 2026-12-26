import { isConversationArchived, isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { coreRpc } from '../lib/api.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import { readGroupDirectory } from '../lib/conversation-directory.js'

export function canLinkAssistant(c?: ConversationSummary) {
  return c !== undefined && !c.hasGroupMembership && c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c)
}

export function canUseAssistant(s: HelmxZustandState, id: number, verified?: ConversationSummary) {
  if (verified && (verified.id !== id || !canLinkAssistant(verified))) return false
  if (!canLinkAssistant(s.summaryById.get(id) ?? verified)) return false
  for (const { pluginId, spec } of s.groupedUi.sidebarItems) {
    if (!spec.conversationGroups) continue
    const plugin = s.pluginById.get(pluginId)
    if (!plugin || !isPluginSummaryActive(plugin)) continue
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

export function assistantConversationId(state: HelmxZustandState) {
  const id = state.prefs.uiPreferences.assistantConversationId
  return id !== undefined && canUseAssistant(state, id) ? id : undefined
}

/** Resolve the shortcut only against a live catalog. An open conversation keeps its own identity on rebind. */
export function assistantTarget(state: HelmxZustandState) {
  const conversationId = state.auth.sseConnected ? assistantConversationId(state) : undefined
  return conversationId === undefined ? { kind: 'assistant' } as const : { kind: 'conversation', conversationId } as const
}
