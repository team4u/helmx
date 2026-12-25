import { isPlainObject, OVERVIEW_CARD_META_SLOT, type ConversationTracking } from '@helmx/protocol/browser'
import { useEffect, useMemo } from 'react'
import { useAuthenticated, useGroupedUi, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'

export function useConversationTracking(): ReadonlyMap<number, ConversationTracking> {
  const { pluginSlots } = useGroupedUi()
  const plugins = usePlugins()
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const sources = useMemo(() => {
    const active = collectEnabledPluginIds(plugins)
    const refs = new Map<string, { pluginId: string; doc: string }>()
    for (const { pluginId, spec } of pluginSlots) {
      if (spec.target !== OVERVIEW_CARD_META_SLOT || !spec.trackingDoc || !active.has(pluginId)) continue
      refs.set(`${pluginId}/${spec.trackingDoc}`, { pluginId, doc: spec.trackingDoc })
    }
    return refs
  }, [pluginSlots, plugins])
  const docs = usePluginDocsSubset([...sources.keys()])
  useEffect(() => {
    if (!authenticated) return
    for (const [key, { pluginId, doc }] of sources) {
      if (!Object.hasOwn(docs, key)) void ensurePluginDoc(pluginId, doc)
    }
  }, [authenticated, sources, docs, ensurePluginDoc])
  return useMemo(() => {
    const tracking = new Map<number, ConversationTracking>()
    for (const doc of Object.values(docs)) {
      if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) continue
      for (const [key, value] of Object.entries(doc.byConversation)) {
        const id = Number(key)
        if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== key) continue
        // A conversation stays open while any contributing provider still follows it.
        if (value === 'open' || (value === 'resolved' && !tracking.has(id))) tracking.set(id, value)
      }
    }
    return tracking
  }, [docs])
}
