import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ARCHIVED_TAG, CoreRpcError, DEFAULT_CONVERSATION_LIST_LIMIT, isConversationArchived } from '@helmx/protocol/browser'
import { coreRpc } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxSelector } from '../lib/store-context.js'
import { visibleRootFilter, type AttentionTreeInput } from '../shell/attention-tree-index.js'
import { resolveNotificationRootId } from '../shell/quiet-notify-model.js'
import {
  buildArchivedOverviewCards, filterOverviewCards, overviewSearch,
  type OverviewCard, type OverviewCardFilter,
} from './overview-model.js'

type ArchiveRow = Pick<OverviewCard, 'root' | 'profileLabel' | 'bucket' | 'childMatch'>
type ArchiveInput = AttentionTreeInput & {
  enabled: boolean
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
      if (signal.aborted) return
      const message = errorText(error).trim() || (error instanceof CoreRpcError ? error.code || `HTTP ${error.status}` : 'archive_load_failed')
      setPage({ ...page, loading: false, error: message })
    })
    return () => controller.abort()
  }, [page, ids, restricted])
  const load = useCallback(() => {
    setPage(prev => prev.loading || prev.offset >= prev.ids.length ? prev : { ...prev, error: undefined, loading: true })
  }, [])
  return { loaded: page.loaded, loading: page.loading, error: page.error, hasMore: page.offset < ids.length, load }
}

export function useArchivedOverview({ conversations, background, profiles, plugins, filters, enabled, includeRoot }: ArchiveInput) {
  const byId = useHelmxSelector(state => state.summaryById)
  const search = useMemo(() => overviewSearch(filters), [filters])
  const candidates = useStableItems(useMemo(() => conversations.filter(c =>
    c.parentConversationId === undefined && c.ownedBy !== 'helmx' && isConversationArchived(c)), [conversations]))
  const roots = useMemo(() => {
    const accept = visibleRootFilter({ profiles, plugins, includeRoot }, true)
    const labels = new Map(profiles.map(p => [p.id, p.name]))
    return candidates.filter(accept).sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .map((root): ArchiveRow => ({ root, profileLabel: labels.get(root.profileId) ?? root.profileId, bucket: 'archived' }))
  }, [candidates, profiles, plugins, includeRoot])

  const matching = useMemo(() => {
    if (!search.needle && !filters.profileId && !filters.project && !filters.nodeId) return roots
    const scoped = roots.filter(row => search.inScope(row.root))
    if (!search.needle || !scoped.length) return scoped
    // Count individual hits before paging. Only their owning roots can be requested from the hub.
    const children = new Map<number, ArchiveRow[]>()
    const byRoot = new Map(scoped.map(row => [row.root.id, row]))
    for (const conv of conversations) {
      if (conv.parentConversationId === undefined || !search.matches(conv)) continue
      const row = byRoot.get(resolveNotificationRootId(byId, conv.id))
      if (!row) continue
      const hits = children.get(row.root.id) ?? []
      hits.push({ ...row, childMatch: { conv, backgroundActive: background.get(conv.id)?.active === true } })
      children.set(row.root.id, hits)
    }
    const matches: ArchiveRow[] = []
    for (const row of scoped) {
      if (search.matchesRoot(row)) matches.push(row)
      for (const hit of children.get(row.root.id) ?? []) matches.push(hit)
    }
    return matches
  }, [roots, conversations, byId, background, search, filters])

  const ids = useStableItems(useMemo(() => enabled ? [...new Set(matching.map(row => row.root.id))] : [], [matching, enabled]))
  const page = useArchivePage(ids, enabled && ids.length !== candidates.length)
  const cards = useMemo(() => {
    if (!page.loaded.size) return []
    const loaded = buildArchivedOverviewCards({ conversations, profiles, plugins, background }, page.loaded)
    return search.needle ? filterOverviewCards(loaded, { ...filters, bucket: 'archived', source: 'human' }) : loaded
  }, [page.loaded, conversations, profiles, plugins, background, filters, search.needle])
  return { ...page, roots, matching, cards }
}
