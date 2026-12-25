import { isPluginSummaryActive, type ConversationSummary } from '@helmx/protocol/browser'
import { readGroupDirectory } from '../../lib/conversation-directory.js'
import type { HelmxExternalStore } from '../../lib/helmx-store.js'
import { agentStandbyTarget, isDraftScope, type AgentTarget } from '../../lib/target-path-model.js'

type Provider = { pluginId: string; doc: string }

export function conversationDraftProviders(store: HelmxExternalStore): Provider[] {
  const providers: Provider[] = []
  for (const { pluginId, spec } of store.getGroupedUi().sidebarItems) {
    const groups = spec.conversationGroups
    if (!groups) continue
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
    const group = readGroupDirectory(getDoc(`${pluginId}/${doc}`))?.byConversation.get(conversation.id)
    if (!group || group.archived) continue
    const draftScope = { pluginId, id: group.id }
    if (!isDraftScope(draftScope)) continue
    const { nodeId, cwd } = group
    return agentStandbyTarget(conversation.profileId, draftScope, { nodeId, cwd })
  }
  return agentStandbyTarget(conversation.profileId)
}
