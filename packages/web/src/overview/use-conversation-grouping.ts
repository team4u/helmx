import { useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useGroupedUi, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isConversationGroupKey, readConversationDirectory, resolveConversationScope } from './conversation-groups.js'

export function useConversationGrouping<T extends string>(requested: T, scopeKey?: string) {
  const { sidebarItems } = useGroupedUi()
  const plugins = usePlugins()
  const { locale } = useWebLocale()
  const authenticated = useAuthenticated()
  const { ensurePluginDoc } = useStoreActions()
  const sources = useMemo(() => {
    const active = collectEnabledPluginIds(plugins)
    const seen = new Set<string>()
    return sidebarItems.flatMap((item) => {
      const doc = item.spec.conversationGroups?.doc
      if (!doc || !active.has(item.pluginId)) return []
      const key = `${item.pluginId}/${doc}`
      if (seen.has(key)) return []
      seen.add(key)
      return [{ item, doc, key }]
    })
  }, [sidebarItems, plugins])
  const docs = usePluginDocsSubset(sources.map(({ key }) => key))
  useEffect(() => {
    if (authenticated) for (const { item, doc } of sources) void ensurePluginDoc(item.pluginId, doc)
  }, [authenticated, sources, ensurePluginDoc])
  const { directories, emptyDirectories } = useMemo(() => {
    const all = sources.flatMap(({ item, key }) => readConversationDirectory(item, docs[key], locale) ?? [])
    return { directories: all.filter((d) => d.groups.size > 0), emptyDirectories: all.filter((d) => !d.groups.size) }
  }, [sources, docs, locale])
  const groupingDirectory = directories.find((d) => d.key === requested)
  const groupBy = isConversationGroupKey(requested) && !groupingDirectory ? 'status' as const : requested
  const scope = useMemo(() => resolveConversationScope(directories, scopeKey), [directories, scopeKey])
  return { directories, emptyDirectories, groupingDirectory, groupBy, scope }
}
