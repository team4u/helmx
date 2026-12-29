import { useMemo } from 'react'
import { CONVERSATION_TREE_MAX_LIMIT, type ConversationTreeQuery, type Profile } from '@helmx/protocol/browser'
import { useAuthConnection, useHelmxExternalStore, useHelmxSelector } from '../lib/store-context.js'
import { useConversationQuery, type ConversationQuery } from '../lib/store/use-conversation-query.js'
import { getOverviewSearchDebounceMs } from '../overview/overview-timing.js'
import { SIDEBAR_RECENT_LIMIT } from './sidebar-search-model.js'

export function useSidebarConversationSearch(input: Pick<ConversationTreeQuery, 'q' | 'scope' | 'profileId' | 'locale'> & {
  blocked: boolean
  profiles: readonly Profile[]
  directoryRevision?: object
  recentRevision: string
  trackingDocs: Readonly<Record<string, unknown>>
}) {
  const { q, scope, profileId, locale, blocked, profiles } = input
  const store = useHelmxExternalStore()!
  const { authenticated, sseConnected } = useAuthConnection()
  const evidence = useHelmxSelector(() => store.getConversationQueryEvidenceVersion())
  const recent = !q && !profileId && !!scope
  const query = useMemo((): ConversationQuery | undefined => {
    if (!authenticated || blocked) return
    if (q || profileId) return {
      q, scope, profileId, locale, rootsOnly: true, includeDirectoryMatches: false,
      bucket: 'all', source: 'human', includeOptions: false, limit: CONVERSATION_TREE_MAX_LIMIT,
    }
    if (scope) return { scope, locale, rootsOnly: true, recentQuiet: true, limit: SIDEBAR_RECENT_LIMIT }
  }, [authenticated, blocked, q, scope, profileId, locale, sseConnected, evidence, profiles,
    scope && input.directoryRevision, recent && input.recentRevision, recent && input.trackingDocs])
  const page = useConversationQuery(query, { invalidation: query ?? input, delay: q ? getOverviewSearchDebounceMs() : 0 })
  const result = useMemo(() => page.result && { latest: page.latest, rows: page.hotRows,
    total: recent ? page.hotRows.length : page.result.counts.all }, [page.result, page.hotRows, page.latest, recent])
  const loading = !!query && (page.loading || page.initialLoading)
  const loadMore = () => { if (!loading) page.load(undefined, true) }
  return { result, error: page.error, loading, hasMore: !!page.nextKey, loadMore, recent, retry: loadMore }
}
