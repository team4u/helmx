import { useGroupMembershipBatch, type GroupMembershipRead } from '@helmx/plugin-client'
import type { ConversationSummary, ConversationTreeRow } from '@helmx/protocol/browser'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { useEffect, useMemo } from 'react'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useAuthenticated, useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePluginCatalogReady, usePluginDocsSubset, usePlugins, useStoreActions } from '../lib/store-context.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { conversationRootFilter, isConversationGroupKey, readConversationDirectory, resolveConversationScope, withDirectoryMembers, type ConversationDirectory } from './conversation-groups.js'

export type ScopeIssue = { status: 'loading' | 'invalid' } | { status: 'error'; retry: () => void }

export function directorySources(sidebarItems: ReturnType<typeof useGroupedUi>['sidebarItems'], plugins: ReturnType<typeof usePlugins>) {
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
}

function matchesAncestorPath(byId: ReadonlyMap<number, ConversationSummary>, id: number, rootId: number,
  path: ConversationTreeRow['ancestorPath']) {
  if (path[0]?.id !== rootId || byId.get(rootId)?.parentConversationId !== undefined) return false
  let current = id
  for (let index = path.length - 1; index >= 0; index--) {
    const ancestor = path[index]!.id
    const live = byId.get(current)
    if (live && live.parentConversationId !== ancestor) return false
    current = ancestor
  }
  return true
}

// Each outgoing batch is checked against the latest store snapshot, even before React commits a directory update.
export function useConversationScopeCheck(scopeKey?: string, resolved?: readonly ConversationDirectory[]) {
  const store = useHelmxExternalStore()
  const { t } = useWebLocale()
  return useMemo(() => {
    if (!scopeKey) return
    const error = t('shell.overview.scopeChanged')
    return (ids: readonly number[], knownRootId?: number, ancestorPath?: ConversationTreeRow['ancestorPath']) => {
      if (!store || !store.getAuthSlice().sseConnected) return t('shell.connection.cannotConnect')
      const sources = directorySources(store.getGroupedUi().sidebarItems, store.getPlugins())
      const independent = scopeKey === 'independent'
      const directories = sources.flatMap(({ item, key }) => {
        const current = readConversationDirectory(item, store.getPluginDoc(key), store.getLocale())
        if (!current?.membership || !resolved) return current ?? []
        // Embedded actions also depend on the viewer. Never reuse point reads across directory snapshots.
        return resolved.find(d => d.key === current.key && d.membership?.snapshot === current.membership?.snapshot) ?? []
      })
      const scope = resolveConversationScope(directories, scopeKey)
      if (independent ? !sources.length || directories.length !== sources.length : !scope) return error
      // The server rechecks point-backed membership under its write reservation.
      const point = scope ? !!scope.directory.membership : directories.some(directory => directory.membership)
      const matches = point && !resolved ? () => true : conversationRootFilter(scope, directories)
      const { summaryById } = store.getState()
      if (!matches || ids.some(id => {
        if (store.isConversationKnownDeleted(id)) return true
        let rootId = summaryById.has(id) ? resolveNotificationRootId(summaryById, id) : knownRootId ?? id
        if (knownRootId !== undefined && ancestorPath && rootId !== knownRootId &&
          !ancestorPath.some(parent => store.isConversationKnownDeleted(parent.id)) && matchesAncestorPath(summaryById, id, knownRootId, ancestorPath)) rootId = knownRootId
        return !matches({ id: rootId })
      })) return error
    }
  }, [store, scopeKey, t, resolved])
}

export function useConversationGrouping<T extends string>(requested: T, scopeKey?: string) {
  const { sidebarItems } = useGroupedUi()
  const plugins = usePlugins()
  const { locale } = useWebLocale()
  const authenticated = useAuthenticated()
  const catalogReady = usePluginCatalogReady()
  const { ensurePluginDoc, retryPluginDoc } = useStoreActions()
  const sources = useMemo(() => directorySources(sidebarItems, plugins), [sidebarItems, plugins])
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
  const groupingDirectoryRegistered = sources.some(source => `groups:${source.key}` === requested)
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
  const includeRoot = useMemo(() => unresolved || (independent && missing)
    ? () => false : conversationRootFilter(scope, independent ? all : undefined), [unresolved, independent, missing, all, scope])
  return { directories, groupingDirectory, groupingDirectoryRegistered, groupBy, scope, scopeIssue, independent, includeRoot, all, directoryIssue }
}

export function useDirectoryMembers(directories: readonly ConversationDirectory[], ids: readonly number[]) {
  const { authenticated, sseConnected, kernelBootId } = useAuthConnection()
  const { readGroupMemberships } = useStoreActions()
  const read = useMemo<GroupMembershipRead>(() => (input, signal) => readGroupMemberships(input, signal), [kernelBootId, directories, readGroupMemberships])
  const lookup = useGroupMembershipBatch(directories.flatMap(d => d.membership
    ? [{ pluginId: d.pluginId, name: d.membership.name, revision: d.membership.revision }] : []), ids, read, authenticated && sseConnected)
  const resolved = useMemo(() => lookup.values ? directories.map(d => withDirectoryMembers(d, lookup.values?.get(d.key.slice(7)))) : directories,
    [directories, lookup.values])
  return { directories: resolved, pending: lookup.pending, error: lookup.error, retry: lookup.retry }
}
