import { isPlainObject, isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import type { HelmxExternalStore } from '../../lib/helmx-store.js'
import { agentStandbyTarget, isDraftScope, type AgentTarget } from '../../lib/target-path-model.js'

type Provider = { pluginId: string; doc: string }

export function conversationDraftProviders(store: HelmxExternalStore): Provider[] {
  const providers: Provider[] = []
  for (const { pluginId, spec } of store.getGroupedUi().sidebarItems) {
    const groups = 'conversationGroups' in spec ? spec.conversationGroups : undefined
    if (!isPlainObject(groups) || typeof groups.doc !== 'string' || !groups.doc.trim()) continue
    if (!store.getPlugins().some((p) => p.id === pluginId && isPluginSummaryActive(p))) continue
    providers.push({ pluginId, doc: groups.doc })
  }
  return providers
}

/** Only a group's declared environment is reusable. The conversation may be inside a temporary worktree. */
export function conversationNewTopicTarget(
  conversation: Pick<ConversationSummary, 'id' | 'profileId'>,
  providers: readonly Provider[],
  getDoc: (key: string) => unknown,
): AgentTarget {
  for (const { pluginId, doc } of providers) {
    const data = getDoc(`${pluginId}/${doc}`)
    if (!isPlainObject(data) || !Array.isArray(data.groups) || !isPlainObject(data.byConversation)) continue
    const draftScope = { pluginId, id: data.byConversation[conversation.id] }
    if (!isDraftScope(draftScope)) continue
    const group: unknown = data.groups.find((g: unknown) => isPlainObject(g) && g.id === draftScope.id)
    if (!isPlainObject(group) || (group.archived !== undefined && group.archived !== false)) continue
    const { nodeId, cwd } = group
    if ((nodeId !== undefined && typeof nodeId !== 'string') || (cwd !== undefined && typeof cwd !== 'string')) continue
    return agentStandbyTarget(conversation.profileId, draftScope, { nodeId, cwd })
  }
  return agentStandbyTarget(conversation.profileId)
}
