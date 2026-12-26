import { isPlainObject, OVERVIEW_CARD_META_SLOT, type ConversationTracking } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { ConversationDirectory, ConversationScope } from './conversation-groups.js'

export function trackingSources(pluginSlots: ReturnType<typeof useGroupedUi>['pluginSlots'], plugins: ReturnType<typeof usePlugins>) {
  const active = collectEnabledPluginIds(plugins)
  const refs = new Map<string, { pluginId: string; doc: string }>()
  for (const { pluginId, spec } of pluginSlots) {
    if (spec.target !== OVERVIEW_CARD_META_SLOT || !spec.trackingDoc || !active.has(pluginId)) continue
    refs.set(`${pluginId}/${spec.trackingDoc}`, { pluginId, doc: spec.trackingDoc })
  }
  return refs
}

export function useConversationTracking(directories: readonly ConversationDirectory[], scope?: ConversationScope) {
  const { pluginSlots } = useGroupedUi()
  const plugins = usePlugins()
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const sources = useMemo(() => trackingSources(pluginSlots, plugins), [pluginSlots, plugins])
  const docs = usePluginDocsSubset([...sources.keys()])
  useEffect(() => {
    if (!authenticated) return
    for (const [key, { pluginId, doc }] of sources) {
      if (!Object.hasOwn(docs, key)) void ensurePluginDoc(pluginId, doc)
    }
  }, [authenticated, sources, docs, ensurePluginDoc])
  return useMemo(() => {
    const tracking = new Map<number, ConversationTracking>()
    const attention = new Set<number>()
    for (const doc of Object.values(docs)) {
      if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
      const scopes = isPlainObject(doc.attentionScopes) ? doc.attentionScopes : undefined
      for (const [key, value] of Object.entries(doc.byConversation)) {
        const id = Number(key)
        if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key) continue
        // A conversation stays open while any contributing provider still follows it.
        if (value === 'open' || (value === 'resolved' && !tracking.has(id))) tracking.set(id, value)
        const requests = scopes?.[key]
        if (value !== 'open' || !Array.isArray(requests)) continue
        if (requests.some(request => {
          if (request === null) return !scope?.group
          if (!isPlainObject(request) || typeof request.id !== 'string') return false
          if (scope && scope.group?.id !== request.id) return false
          return directories.some(d => (!scope || d === scope.directory) && d.pluginId === request.pluginId && d.byConversation.get(id)?.id === request.id)
        })) attention.add(id)
      }
    }
    return { tracking, attention, trackingDocs: docs, ready: Object.keys(docs).length === sources.size }
  }, [docs, directories, scope, sources])
}
