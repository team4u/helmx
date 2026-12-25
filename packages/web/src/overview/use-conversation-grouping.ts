import { useCallback, useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useGroupedUi, useHelmxSelector, usePluginCatalogReady, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isConversationGroupKey, readConversationDirectory, resolveConversationScope, scopeOverviewCards } from './conversation-groups.js'
import type { OverviewCard } from './overview-model.js'

export type ScopeIssue = { status: 'loading' | 'invalid' } | { status: 'error'; retry: () => void }

export function useConversationGrouping<T extends string>(requested: T, scopeKey?: string) {
  const { sidebarItems } = useGroupedUi()
  const plugins = usePlugins()
  const { locale } = useWebLocale()
  const authenticated = useAuthenticated()
  const catalogReady = usePluginCatalogReady()
  const { ensurePluginDoc, retryPluginDoc } = useStoreActions()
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
    if (!authenticated) return
    for (const { item, doc, key } of sources) {
      if (!Object.hasOwn(docs, key)) void ensurePluginDoc(item.pluginId, doc)
    }
  }, [authenticated, sources, docs, ensurePluginDoc])
  const { all, directories, emptyDirectories } = useMemo(() => {
    const all = sources.flatMap(({ item, key }) => readConversationDirectory(item, docs[key], locale) ?? [])
    return { all, directories: all.filter((d) => d.groups.size > 0), emptyDirectories: all.filter((d) => !d.groups.size) }
  }, [sources, docs, locale])
  const groupingDirectory = directories.find((d) => d.key === requested)
  const groupBy = isConversationGroupKey(requested) && !groupingDirectory ? 'status' as const : requested
  const scope = useMemo(() => resolveConversationScope(directories, scopeKey), [directories, scopeKey])
  const source = sources.find(({ key }) => scopeKey?.startsWith(`groups:${key}/`))
  const settled = useHelmxSelector(({ live, loadErrors }) => source !== undefined && (
    Object.hasOwn(live.pluginDocs, source.key) || loadErrors[`doc:${source.key}`] !== undefined
  ))
  const unresolved = Boolean(scopeKey && !scope)
  let scopeIssue: ScopeIssue | undefined
  if (unresolved) {
    // Only an authoritative catalog or a readable directory can invalidate a saved selection.
    if (source ? all.some((d) => d.key === `groups:${source.key}`) : catalogReady) scopeIssue = { status: 'invalid' }
    else if (source && settled) scopeIssue = { status: 'error', retry: () => { void retryPluginDoc(source.item.pluginId, source.doc) } }
    else scopeIssue = { status: 'loading' }
  }
  const filterCards = useCallback((cards: OverviewCard[]) => unresolved ? [] : scopeOverviewCards(cards, scope), [unresolved, scope])
  const missing = sources.find(source => !all.some(d => d.key === `groups:${source.key}`))
  const failed = useHelmxSelector(({ live, loadErrors }) => !!missing && (
    Object.hasOwn(live.pluginDocs, missing.key) || loadErrors[`doc:${missing.key}`] !== undefined
  ))
  const directoryIssue: ScopeIssue | undefined = !missing ? undefined : failed
    ? { status: 'error', retry: () => { void retryPluginDoc(missing.item.pluginId, missing.doc) } }
    : { status: 'loading' }
  return { directories, emptyDirectories, groupingDirectory, groupBy, scope, scopeIssue, filterCards, all, directoryIssue }
}
