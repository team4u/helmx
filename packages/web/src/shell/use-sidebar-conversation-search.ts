import { useMemo } from 'react'
import { CONVERSATION_TREE_MAX_LIMIT, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { useAuthenticated } from '../lib/store-context.js'
import { useConversationQuery, type ConversationQuery } from '../lib/store/use-conversation-query.js'
import { getOverviewSearchDebounceMs, SIDEBAR_RECENT_LIMIT } from '../overview/overview-model.js'

export function useSidebarConversationSearch(input: Pick<ConversationTreeQuery, 'q' | 'scope' | 'profileId' | 'locale'> & {
  blocked: boolean
}) {
  const { q, scope, profileId, locale, blocked } = input
  const authenticated = useAuthenticated()
  const recent = !q && !profileId && !!scope
  const query = useMemo((): ConversationQuery | undefined => {
    if (!authenticated || blocked) return
    if (q || profileId) return {
      q, scope, profileId, locale, rootsOnly: true, includeDirectoryMatches: false,
      bucket: 'all', source: 'human', includeOptions: false, limit: CONVERSATION_TREE_MAX_LIMIT,
    }
    if (scope) return { scope, locale, rootsOnly: true, recentIdle: true, limit: SIDEBAR_RECENT_LIMIT }
  }, [authenticated, blocked, q, scope, profileId, locale])
  const page = useConversationQuery(query, { delay: q ? getOverviewSearchDebounceMs() : 0 })
  const result = useMemo(() => page.result && { bootId: page.result.bootId, latest: page.latest, rows: page.hotRows, stale: page.stale,
    total: recent ? page.hotRows.length : page.result.counts.all }, [page.result, page.hotRows, page.latest, page.stale, recent])
  const loading = !!query && (page.loading || page.initialLoading)
  const loadMore = () => { if (!loading) page.load(undefined, true) }
  return { result, error: page.error, loading, hasMore: !!page.nextKey, loadMore, recent, retry: loadMore }
}
