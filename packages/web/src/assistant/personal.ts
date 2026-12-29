import { DEFAULT_PROFILE_ID, isPersonalAssistantConversation, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { coreRpc } from '../lib/api.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import { defaultDraftScope } from '../lib/conversation-directory.js'
import { agentStandbyTarget } from '../lib/target-path-model.js'

export function canUseAssistant(s: HelmxZustandState, id: number, verified?: ConversationSummary) {
  if (verified && (verified.id !== id || !isPersonalAssistantConversation(verified))) return false
  return isPersonalAssistantConversation(s.summaryById.get(id) ?? verified)
}

export async function assertAssistantTarget(store: HelmxExternalStore, id: number, t: WebMessageTranslator) {
  const summary = await coreRpc.call('conversations.get', { conversationId: id, view: 'summary' })
  if (!summary || !canUseAssistant(store.zustand.getState(), id, summary)) {
    throw new Error(`#${id} · ${t('shell.assistant.unavailable')}`)
  }
}

// Do not scan the entire history on composer, navigation or other unrelated store updates.
const recentByCatalog = new WeakMap<ConversationSummary[], ConversationSummary | undefined>()
function mostRecent(conversations: ConversationSummary[]) {
  if (recentByCatalog.has(conversations)) return recentByCatalog.get(conversations)
  let recent: ConversationSummary | undefined
  for (const c of conversations) {
    if (!isPersonalAssistantConversation(c)) continue
    if (!recent || c.updatedAt > recent.updatedAt || (c.updatedAt === recent.updatedAt && c.id > recent.id)) recent = c
  }
  recentByCatalog.set(conversations, recent)
  return recent
}

/** Only the unresolved shortcut follows incoming snapshots. A real tab always keeps its own destination. */
export function assistantTarget(state: HelmxZustandState) {
  if (!state.auth.sseConnected) return { kind: 'assistant' } as const
  const recent = mostRecent(state.live.conversations)
  if (recent) return { kind: 'conversation', conversationId: recent.id } as const
  const scope = defaultDraftScope(state.groupedUi.sidebarItems, key => state.live.pluginDocs[key])
  if (!scope && state.groupedUi.sidebarItems.some(item => item.spec.conversationGroups?.membershipField)) return { kind: 'assistant' } as const
  return agentStandbyTarget(DEFAULT_PROFILE_ID, scope)
}

export function recentAssistantId(state: HelmxZustandState) {
  const target = assistantTarget(state)
  return target.kind === 'conversation' ? target.conversationId : undefined
}
