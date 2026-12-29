import { useMemo, useSyncExternalStore } from 'react'
import { useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePlugins } from '../lib/store-context.js'
import type { DraftScope } from '@helmx/protocol/browser'
import { draftGroup, readGroupDirectory, readSessionGroup } from '../lib/conversation-directory.js'
import type { HelmxExternalStore } from '../lib/helmx-store.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { conversationDraftProviders } from './agent-standby/conversation-draft-scope.js'

export function useComposerMembership(conversationId: number) {
  const store = useHelmxExternalStore()
  const { sidebarItems } = useGroupedUi()
  const plugins = usePlugins()
  const rootId = useHelmxSelector(s => resolveNotificationRootId(s.summaryById, conversationId))
  const keys = useMemo(() => store ? conversationDraftProviders(store).flatMap(({ pluginId, membershipDoc, membershipField }) =>
    membershipDoc && membershipField ? [{ pluginId, docName: membershipDoc, conversationId: rootId }] : []) : [],
    [store, sidebarItems, plugins, rootId])
  const subscribe = useMemo(() => (notify: () => void) => {
    const release = store && keys.map(key => store.actions.subscribeSessionDoc(key, notify))
    return () => release?.forEach(off => off())
  }, [store, keys])
  const read = () => JSON.stringify(keys.map(key => {
    const doc = store?.actions.getSessionDocState(key)
    return doc?.connected && doc.hasValue && !doc.error ? doc.value : undefined
  }))
  return useSyncExternalStore(subscribe, read, read)
}

export function readComposerGroups(store: HelmxExternalStore | null, conversationId: number) {
  const providers = new Map<string, string>()
  let ready = true
  if (store) {
    const rootId = resolveNotificationRootId(store.getState().summaryById, conversationId)
    for (const { pluginId, doc, membershipDoc, membershipField } of conversationDraftProviders(store)) {
      let groupId: string | undefined
      if (membershipDoc && membershipField) {
        const state = store.actions.getSessionDocState({ pluginId, docName: membershipDoc, conversationId: rootId })
        if (state.connected && state.hasValue && !state.error) groupId = readSessionGroup(state.value, membershipField)
      } else {
        const directory = readGroupDirectory(store.getPluginDoc(`${pluginId}/${doc}`))
        if (directory) groupId = directory.byConversation.get(rootId)?.id
      }
      if (groupId === undefined) ready = false
      else providers.set(pluginId, groupId)
    }
  }
  const groups: DraftScope[] = Array.from(providers, ([pluginId, id]) => ({ pluginId, id }))
  const meta = Object.fromEntries(Array.from(providers, ([pluginId, scopeId]) => [pluginId, { scopeId }]))
  return { groups, ready, input: providers.size ? { meta } : {} }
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
