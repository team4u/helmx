import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ConversationDetail } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import {
  outlineBranch, outlinePageNode, resolveOutlineNodeKey, type OutlineAnchor, type OutlineFilterMode,
  type OutlineHumanNode, type OutlineNode,
} from './outline-model.js'

export interface OutlineSource {
  id: number
  paged: boolean
  sparse: boolean
  active?: OutlineAnchor
  activeTurn?: string
  cached: (entryId: string) => OutlineNode[] | undefined
  project: (detail: ConversationDetail) => OutlineNode[]
  search: () => OutlineNode[]
}

type Branch = { expanded: boolean; nodes: readonly OutlineNode[] }
type OutlinePage = Pick<ConversationDetail, 'outline' | 'nextCursor' | 'newerCursor'>
const PAGE_TURNS = 40

/** Cursors belong to the outline query, never to the timeline. Replace the entire page on either edge. */
export function useOutlineBrowser(
  source: OutlineSource | undefined, local: readonly OutlineNode[], open: boolean, mode: OutlineFilterMode, query: string,
) {
  const { t } = useWebLocale()
  const q = query.trim()
  const remote = !!source && open && (source.paged || (q !== '' && source.sparse))
  const id = source?.id
  const [page, setPage] = useState<OutlinePage>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<{ message: string; cursor?: string; root?: OutlineHumanNode }>()
  const [branches, setBranches] = useState<ReadonlyMap<string, Branch>>(() => new Map())
  const [loadingTurn, setLoadingTurn] = useState<string>()
  const request = useRef<AbortController | undefined>(undefined)
  const branch = useRef<AbortController | undefined>(undefined)

  const clearBranches = () => {
    branch.current?.abort()
    setLoadingTurn(undefined)
    setBranches(previous => previous.size ? new Map() : previous)
  }
  const loadPage = useStableCallback((cursor?: string) => {
    if (!remote || id === undefined) return
    request.current?.abort()
    const { signal } = request.current = new AbortController()
    const around = Number(source?.activeTurn)
    clearBranches()
    setPending(true)
    setError(undefined)
    void conversationsApi.getDetail(id, {
      view: 'outline', turns: PAGE_TURNS, signal,
      ...(q ? { q } : {}), ...(cursor ? { cursor } : !q && around > 0 ? { aroundEntryId: around } : {}),
    }).then(({ outline, nextCursor, newerCursor }) => {
      if (signal.aborted) return
      if (!outline) throw new Error(t('shell.history.entryLoadFailed'))
      setPage({ outline, nextCursor, newerCursor })
    }).catch(err => { if (!signal.aborted) setError({ message: errorText(err), cursor }) })
      .finally(() => { if (!signal.aborted) setPending(false) })
  })

  useLayoutEffect(() => {
    setPage(undefined)
    setError(undefined)
    setPending(remote)
    clearBranches()
    // The reading line is published by the timeline layout effect when the popover opens.
    const timer = remote ? setTimeout(loadPage, q ? 180 : 0) : undefined
    return () => {
      clearTimeout(timer)
      request.current?.abort()
      branch.current?.abort()
    }
  }, [id, open, remote, q, loadPage])

  const toggleTurn = async (root: OutlineHumanNode) => {
    branch.current?.abort()
    setLoadingTurn(undefined)
    setError(undefined)
    if (pending || loadingTurn === root.key) return
    const saved = branches.get(root.key)
    if (saved) {
      setBranches(previous => new Map(previous).set(root.key, { ...saved, expanded: !saved.expanded }))
      return
    }
    if (!source) return
    const { signal } = branch.current = new AbortController()
    try {
      let children = source.cached(root.entryId)
      if (!children) {
        setLoadingTurn(root.key)
        const detail = await conversationsApi.getDetail(source.id, {
          view: 'dialogue', turns: 1, aroundEntryId: Number(root.entryId), signal,
        })
        if (signal.aborted) return
        if (!detail.entries.some(entry => String(entry.id) === root.entryId)) throw new Error(t('shell.nav.searchEntryGone'))
        children = source.project(detail)
      }
      const nodes = outlineBranch(children, root)
      setBranches(previous => new Map(previous).set(root.key, { expanded: true, nodes }))
    } catch (err) {
      if (!signal.aborted) setError({ message: errorText(err), root })
    } finally {
      if (!signal.aborted) setLoadingTurn(undefined)
    }
  }

  const localSearch = open && !!source && !remote && q !== ''
  const nodes = useMemo(() => {
    if (!source || !open) return local
    if (localSearch) return source.search()
    const roots = remote && page?.outline ? page.outline.map(row => outlinePageNode(row, t)) : remote && q ? [] : local
    if (mode === 'questions' || branches.size === 0) return roots
    return roots.flatMap(node => {
      const branch = branches.get(node.key)
      return branch?.expanded ? [node, ...branch.nodes] : [node]
    })
  }, [local, source, open, localSearch, remote, page, t, mode, branches, q])
  const retry = () => error?.root ? void toggleTurn(error.root) : loadPage(error?.cursor)
  const activeRoot = nodes.find(node => node.entryId === source?.activeTurn)
  const activeKey = source?.active && resolveOutlineNodeKey(nodes, source.active)
  return {
    nodes, activeKey: activeKey ?? activeRoot?.key, page, loadPage, pending, error: error?.message, retry, branches, loadingTurn, toggleTurn,
    remoteSearch: remote && q !== '', browsing: !!source && !localSearch,
  }
}
