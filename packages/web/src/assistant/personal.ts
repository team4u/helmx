import { DEFAULT_PROFILE_ID, isPersonalAssistantConversation, isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { coreRpc } from '../lib/api.js'
import type { HelmxExternalStore, HelmxZustandState } from '../lib/helmx-store.js'
import { readGroupDirectory } from '../lib/conversation-directory.js'
import { agentStandbyTarget } from '../lib/target-path-model.js'

function memberships(state: HelmxZustandState) {
  const groups: ReadonlyMap<number, unknown>[] = []
  for (const { pluginId, spec } of state.groupedUi.sidebarItems) {
    if (!spec.conversationGroups) continue
    const plugin = state.pluginById.get(pluginId)
    if (!plugin || !isPluginSummaryActive(plugin)) continue
    const directory = readGroupDirectory(state.live.pluginDocs[`${pluginId}/${spec.conversationGroups.doc}`])
    if (!directory) return
    groups.push(directory.byConversation)
  }
  return groups
}

export function canUseAssistant(s: HelmxZustandState, id: number, verified?: ConversationSummary) {
  if (verified && (verified.id !== id || !isPersonalAssistantConversation(verified))) return false
  return isPersonalAssistantConversation(s.summaryById.get(id) ?? verified) && memberships(s)?.every(group => !group.has(id)) === true
}

/** A newly created draft may have changed ownership in another window before SSE catches up. */
export async function assertAssistantTarget(store: HelmxExternalStore | null, id: number, t: WebMessageTranslator) {
  const summary = await coreRpc.call('conversations.get', { conversationId: id, view: 'summary' })
  if (!store || !summary || !canUseAssistant(store.zustand.getState(), id, summary)) {
    throw new Error(`#${id} · ${t('shell.assistant.unavailable')}`)
  }
}

export const assistantRecency = (a: ConversationSummary, b: ConversationSummary) => b.updatedAt - a.updatedAt || b.id - a.id

// Do not scan the entire history on composer, navigation or other unrelated store updates.
const recentByCatalog = new WeakMap<ConversationSummary[], { groups: ReadonlyMap<number, unknown>[]; recent?: ConversationSummary }>()
function mostRecent(conversations: ConversationSummary[], groups: ReadonlyMap<number, unknown>[]) {
  const cached = recentByCatalog.get(conversations)
  if (cached && cached.groups.length === groups.length && groups.every((group, i) => cached.groups[i] === group)) return cached.recent
  let recent: ConversationSummary | undefined
  for (const c of conversations) {
    if (!isPersonalAssistantConversation(c) || groups.some(group => group.has(c.id))) continue
    if (!recent || assistantRecency(c, recent) < 0) recent = c
  }
  recentByCatalog.set(conversations, { groups, recent })
  return recent
}

/** Only the unresolved shortcut follows incoming snapshots. A real tab always keeps its own destination. */
export function assistantTarget(state: HelmxZustandState) {
  const groups = state.auth.sseConnected && memberships(state)
  if (!groups) return { kind: 'assistant' } as const
  const preferred = state.prefs.uiPreferences.assistantHomeConversationId
  if (preferred && isPersonalAssistantConversation(state.summaryById.get(preferred)) && groups.every(group => !group.has(preferred))) {
    return { kind: 'conversation', conversationId: preferred } as const
  }
  const recent = mostRecent(state.live.conversations, groups)
  return recent ? { kind: 'conversation', conversationId: recent.id } as const : agentStandbyTarget(DEFAULT_PROFILE_ID)
}

export function assistantHomeConversationId(state: HelmxZustandState) {
  const target = assistantTarget(state)
  return target.kind === 'conversation' ? target.conversationId : undefined
}
