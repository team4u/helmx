import type { DraftScope } from '@helmx/protocol/browser'
import { draftGroup, readGroupDirectory } from '../lib/conversation-directory.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { conversationDraftProviders } from './agent-standby/conversation-draft-scope.js'

export function readComposerGroups(store: HelmxExternalStore | null, conversationId: number) {
  const providers = new Map<string, string | null>()
  if (store) {
    for (const { pluginId, doc } of conversationDraftProviders(store)) {
      const directory = readGroupDirectory(store.getPluginDoc(`${pluginId}/${doc}`))
      const group = directory?.byConversation.get(conversationId)
      if (group || !providers.has(pluginId)) providers.set(pluginId, group?.id ?? null)
    }
  }
  // Empty providers still guard against a stale unlinked snapshot, but do not change the draft's identity.
  const groups: DraftScope[] = []
  for (const [pluginId, id] of providers) if (id !== null) groups.push({ pluginId, id })
  const meta = Object.fromEntries(Array.from(providers, ([pluginId, scopeId]) => [pluginId, { scopeId }]))
  return { groups, input: providers.size ? { meta } : {} }
}

export function sameComposerGroups(a: readonly DraftScope[], b: readonly DraftScope[]): boolean {
  return a.length === b.length && a.every(scope => b.some(other => scope.pluginId === other.pluginId && scope.id === other.id))
}

export function composerGroupLabels(store: HelmxExternalStore | null, groups: readonly DraftScope[]): string {
  return groups.map(scope => {
    const group = store && draftGroup(scope, store.getGroupedUi().sidebarItems, store.getPluginDoc)
    return group?.label ?? scope.id
  }).join(', ')
}
