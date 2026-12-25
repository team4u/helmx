import { useCallback, useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthenticated, useGroupedUi, useHelmxSelector, usePluginCatalogReady, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isIndependent, isConversationGroupKey, readConversationDirectory, resolveConversationScope, scopeOverviewCards } from './conversation-groups.js'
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
  const { all, directories } = useMemo(() => {
    const all = sources.flatMap(({ item, key }) => readConversationDirectory(item, docs[key], locale) ?? [])
    return { all, directories: all.filter((d) => d.groups.size > 0) }
  }, [sources, docs, locale])
  const groupingDirectory = directories.find((d) => d.key === requested)
  const groupBy = isConversationGroupKey(requested) && !groupingDirectory ? 'status' as const : requested
  const scope = useMemo(() => resolveConversationScope(all, scopeKey), [all, scopeKey])
  const source = sources.find(({ key }) => scopeKey?.startsWith(`groups:${key}/`))
  const settled = useHelmxSelector(({ live, loadErrors }) => source !== undefined && (
    Object.hasOwn(live.pluginDocs, source.key) || loadErrors[`doc:${source.key}`] !== undefined
  ))
  const independent = scopeKey === 'independent'
  const unresolved = Boolean(scopeKey && !scope && !independent)
  let scopeIssue: ScopeIssue | undefined
  if (unresolved) {
    // Only an authoritative catalog or a readable directory can invalidate a saved selection.
    if (source ? all.some((d) => d.key === `groups:${source.key}`) : catalogReady) scopeIssue = { status: 'invalid' }
    else if (source && settled) scopeIssue = { status: 'error', retry: () => { void retryPluginDoc(source.item.pluginId, source.doc) } }
    else scopeIssue = { status: 'loading' }
  }
  const missing = sources.find(source => !all.some(d => d.key === `groups:${source.key}`))
  const failed = useHelmxSelector(({ live, loadErrors }) => !!missing && (
    Object.hasOwn(live.pluginDocs, missing.key) || loadErrors[`doc:${missing.key}`] !== undefined
  ))
  const directoryIssue: ScopeIssue | undefined = !missing ? undefined : failed
    ? { status: 'error', retry: () => { void retryPluginDoc(missing.item.pluginId, missing.doc) } }
    : { status: 'loading' }
  if (independent) scopeIssue = directoryIssue
  const filterCards = useCallback((cards: OverviewCard[]) => {
    if (unresolved || (independent && missing)) return []
    return independent ? cards.filter(card => isIndependent(all, card.root.id)) : scopeOverviewCards(cards, scope)
  }, [unresolved, independent, missing, all, scope])
  return { directories, groupingDirectory, groupBy, scope, scopeIssue, independent, filterCards, all, directoryIssue }
}
