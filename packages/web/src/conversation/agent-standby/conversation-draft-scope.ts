import { isPluginSummaryActive, type ConversationSummary, type DraftScope } from '@helmx/protocol/browser'
import { readGroupCatalog, readGroupDirectory } from '../../lib/conversation-directory.js'
import type { HelmxExternalStore } from '../../lib/helmx-store.js'
import { agentStandbyTarget, isDraftScope, type AgentTarget } from '../../lib/target-path-model.js'

type Provider = { pluginId: string; doc: string; pointMembership?: boolean; membershipDoc?: string; membershipField?: string }

export const draftGroupCatalog = (provider: Provider, value: unknown) =>
  provider.pointMembership ? readGroupCatalog(value) : readGroupDirectory(value)?.groups

export function conversationDraftProviders(store: HelmxExternalStore): Provider[] {
  const providers: Provider[] = []
  const seen = new Set<string>()
  for (const { pluginId, spec } of store.getGroupedUi().sidebarItems) {
    const groups = spec.conversationGroups
    if (!groups) continue
    const key = `${pluginId}/${groups.doc}`
    if (seen.has(key)) continue
    if (!store.getPlugins().some((p) => p.id === pluginId && isPluginSummaryActive(p))) continue
    seen.add(key)
    providers.push({ pluginId, doc: groups.doc, pointMembership: groups.membershipField !== undefined, membershipDoc: groups.membershipDoc, membershipField: groups.membershipField })
  }
  return providers
}

/** Before the first input, even a project draft normally owns an independent conversation.
 * The server checks the selected scope again before publishing each write. */
export function standbyWriteScope(store: HelmxExternalStore | null, id: number, scope?: DraftScope): string {
  if (store && scope) {
    for (const provider of conversationDraftProviders(store)) {
      if (provider.pluginId !== scope.pluginId) continue
      const key = `${provider.pluginId}/${provider.doc}`
      const value = store.getPluginDoc(key)
      if (!draftGroupCatalog(provider, value)?.has(scope.id)) continue
      const member = provider.pointMembership ? store.getConversationSummary(id)?.hasGroupMembership : readGroupDirectory(value)?.byConversation.has(id)
      if (member) return `groups:${key}/${scope.id}`
    }
  }
  return 'independent'
}

/** Only a group's declared environment is reusable. The conversation may be inside a temporary worktree. */
export function conversationNewTopicTarget(
  conversation: Pick<ConversationSummary, 'id' | 'profileId'>,
  providers: readonly Provider[],
  getDoc: (key: string) => unknown,
  memberships?: ReadonlyMap<string, string | null>,
): AgentTarget | undefined {
  for (const { pluginId, doc, pointMembership } of providers) {
    const key = `${pluginId}/${doc}`
    const value = getDoc(key)
    const membership = memberships?.get(key)
    if (pointMembership && membership === undefined) return
    const group = pointMembership ? readGroupCatalog(value)?.get(membership ?? '') : readGroupDirectory(value)?.byConversation.get(conversation.id)
    if (pointMembership && membership && !group) return
    if (!group || group.archived) continue
    const draftScope = { pluginId, id: group.id }
    if (!isDraftScope(draftScope)) continue
    const { nodeId, cwd } = group
    return agentStandbyTarget(conversation.profileId, draftScope, { nodeId, cwd })
  }
  return agentStandbyTarget(conversation.profileId)
}
