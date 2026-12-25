import { useEffect, useMemo, useRef, useState } from 'react'
import { ARCHIVED_TAG, DEFAULT_CONVERSATION_LIST_LIMIT, isConversationArchived } from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { visibleRootFilter, type AttentionTreeInput } from '../shell/attention-tree-index.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import { isIndependent, type ConversationScope } from './conversation-groups.js'
import {
  buildArchivedOverviewCards, overviewCardMatchesQuery, overviewDescendantMatchesQuery, overviewNodeKey, overviewProjectKey,
  type OverviewCard, type OverviewCardFilter,
} from './overview-model.js'

type ArchiveRoot = Pick<OverviewCard, 'root' | 'profileLabel' | 'bucket'>
type ArchiveInput = AttentionTreeInput & {
  enabled: boolean
  scope?: ConversationScope
  independent: boolean
  filters: Omit<OverviewCardFilter, 'bucket'>
}

// Bound the GET query even when the filter matches thousands of roots. The hub pages within each window.
const WINDOW_SIZE = 2 * DEFAULT_CONVERSATION_LIST_LIMIT

// Preserve identity on unrelated SSE updates without indexing each array in another Map.
function useStableItems<T>(items: T[]): T[] {
  const previous = useRef(items)
  const prior = previous.current
  if (prior !== items && (prior.length !== items.length || items.some((item, index) => item !== prior[index]))) previous.current = items
  return previous.current
}

interface ArchivePage {
  ids: number[]
  restricted: boolean
  loaded: Set<number>
  offset: number
  cursor?: string
  loading: boolean
  error?: string
}

function useArchivePage(ids: number[], restricted: boolean) {
  const initialPage = (): ArchivePage => ({ ids, restricted, loaded: new Set(), offset: 0, loading: ids.length > 0 })
  const [page, setPage] = useState(initialPage)
  if (page.ids !== ids || page.restricted !== restricted) setPage(initialPage())
  useEffect(() => {
    if (!page.loading) return
    const controller = new AbortController()
    const { signal } = controller
    const { offset, cursor } = page
    const conversationIds = restricted ? ids.slice(offset, offset + WINDOW_SIZE) : undefined
    void coreRpc.call('conversations.list', {
      tag: ARCHIVED_TAG, level: 'top', ownedBy: 'human', sort: 'createdAt', limit: DEFAULT_CONVERSATION_LIST_LIMIT,
      ...(conversationIds && { conversationIds }), ...(cursor && { cursor }),
    }, { signal }).then(({ conversations, nextCursor }) => {
      if (signal.aborted) return
      // Keep only server page membership. The live index owns summaries, including edits after this request.
      const loaded = new Set(page.loaded)
      for (const { id } of conversations) loaded.add(id)
      setPage({ ...page, loaded, cursor: nextCursor, loading: false, offset: nextCursor ? offset : offset + (conversationIds?.length ?? ids.length) })
    }).catch((error: unknown) => {
      if (!signal.aborted) setPage({ ...page, loading: false, error: errorText(error) })
    })
    return () => controller.abort()
  }, [page, ids, restricted])
  return {
    loaded: page.loaded, loading: page.loading, error: page.error, hasMore: page.offset < ids.length,
    load: () => setPage(prev => ({ ...prev, error: undefined, loading: true })),
  }
}

export function useArchivedOverview({ conversations, background, profiles, plugins, filters, enabled, scope, independent }: ArchiveInput) {
  const byId = useHelmxSelector(state => state.summaryById)
  const { directories, nodeId, profileId, project } = filters
  const needle = filters.query?.trim().toLowerCase() ?? ''
  const candidates = useStableItems(useMemo(() => conversations.filter(c =>
    c.parentConversationId === undefined && c.ownedBy !== 'helmx' && isConversationArchived(c)), [conversations]))
  const roots = useMemo(() => {
    const accept = visibleRootFilter({ profiles, plugins, includeRoot: root => {
      if (scope) return scope.directory.byConversation.get(root.id) === scope.group
      return !independent || isIndependent(directories ?? [], root.id)
    } }, true)
    const labels = new Map(profiles.map(p => [p.id, p.name]))
    return candidates.filter(accept).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .map((root): ArchiveRoot => ({ root, profileLabel: labels.get(root.profileId) ?? root.profileId, bucket: 'archived' }))
  }, [candidates, profiles, plugins, scope, independent, directories])

  const matching = useMemo(() => {
    if (!profileId && !nodeId && !project && !needle) return roots
    // Match descendants before paging: a child need not be tagged, in the same profile, or in the directory.
    const descendantHits = new Set<number>()
    if (needle && roots.length) {
      for (const conv of conversations) {
        if (conv.parentConversationId !== undefined && overviewDescendantMatchesQuery({ conv, backgroundActive: false }, needle)) {
          descendantHits.add(resolveNotificationRootId(byId, conv.id))
        }
      }
    }
    return roots.filter(row => (!profileId || row.root.profileId === profileId) &&
      (!nodeId || overviewNodeKey(row.root) === nodeId) && (!project || overviewProjectKey(row.root) === project) &&
      (!needle || descendantHits.has(row.root.id) || overviewCardMatchesQuery({ ...row, summaryText: '', descendants: [] }, needle, directories)))
  }, [roots, conversations, byId, profileId, nodeId, project, needle, directories])

  const ids = useStableItems(useMemo(() => enabled ? matching.map(row => row.root.id) : [], [matching, enabled]))
  const page = useArchivePage(ids, enabled && matching.length !== candidates.length)
  const cards = useMemo(() => {
    if (!page.loaded.size) return []
    return buildArchivedOverviewCards({ conversations, profiles, plugins, background, includeRoot: root => page.loaded.has(root.id) })
  }, [page.loaded, conversations, profiles, plugins, background])
  return { ...page, roots, matching, cards }
}
