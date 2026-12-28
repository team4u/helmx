/**
 * Data hooks for the builtin:swarm client (strict boundary parsing, cancellation-safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatErrorMessage, useConversationSummaries, usePluginContext, usePluginLocale, useSharedNowMs, utf8ByteLength } from '@helmx/plugin-client'
import {
  isPlainObject, parseBoardReadPage, parseBoardView, parseListGroupsResponse,
  type BoardPost, type BoardViewDoc, type SwarmGroupOption,
} from './board-model.ts'
import { panelStatusInvalid } from './copy.ts'

export { useSharedNowMs as useElapsedNowMs }

export function useBoardMemberSummaries(board: BoardViewDoc | undefined) {
  const ids = board?.members.flatMap(member =>
    board.group.status === 'active' && member.lifecycle === 'active' || member.runDurationMs === undefined || member.turnCount === undefined
      ? [member.conversationId] : []) ?? []
  const { byId } = useConversationSummaries(ids)
  return useMemo(() => [...byId.values()].flatMap(state => state.summary ? [state.summary] : []), [byId])
}

const BOARD_WINDOW_BYTES = 256 * 1024
const BOARD_WINDOW_POSTS = 200

function mergeBoardTail(existing: readonly BoardPost[], incoming: readonly BoardPost[]): BoardPost[] {
  const bySeq = new Map(existing.map((post) => [post.seq, post]))
  for (const post of incoming) bySeq.set(post.seq, post)
  const sorted = Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq)
  const retained: BoardPost[] = []
  let bytes = 0
  for (const post of sorted) {
    bytes += utf8ByteLength(JSON.stringify(post)) + 1
    if (retained.length >= BOARD_WINDOW_POSTS || bytes > BOARD_WINDOW_BYTES) break
    retained.push(post)
  }
  return retained.reverse()
}
const errText = formatErrorMessage

export interface SwarmBoardFallbackState { view: BoardViewDoc | undefined; loading: boolean; error: string | undefined; reload: () => void }
export interface SwarmConversationGroupsFallbackState { groups: SwarmGroupOption[]; loading: boolean; error: string | undefined; loadOlder?: () => void; showLatest?: () => void }
export interface SwarmBoardReadState { posts: readonly BoardPost[]; loading: boolean; loadingEarlier: boolean; hasEarlier: boolean; error: string | undefined; retry: () => void; loadEarlier: () => void; restorePage: () => void; showLatest?: () => void }
export interface SwarmBoardPeekState { post: BoardPost | undefined; loading: boolean; error: string | undefined; retry: () => void }

// Reads have different retention rules, but each effect owns exactly one publication.
function useBoardQuery<T>(action: string, input: object | undefined, conversationId: number | undefined,
  parse: (raw: unknown) => T | undefined, clearOnFailure = false) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const [data, setData] = useState<T>()
  const [status, setStatus] = useState<{ loading: boolean; error?: string }>({ loading: false })
  const [nonce, setNonce] = useState(0)
  const retry = useCallback(() => setNonce(n => n + 1), [])
  useEffect(() => {
    if (!input) {
      if (clearOnFailure) setData(undefined)
      setStatus({ loading: false })
      return
    }
    let active = true
    setStatus({ loading: true })
    void ctx.callAction(action, input, { conversationId }).then(raw => {
      if (!active) return
      const result = parse(raw)
      if (!result) throw new Error(panelStatusInvalid(locale))
      setData(result)
      setStatus({ loading: false })
    }).catch((error: unknown) => {
      if (!active) return
      if (clearOnFailure) setData(undefined)
      setStatus({ loading: false, error: errText(error) })
    })
    return () => { active = false }
  }, [action, input, conversationId, ctx, locale, nonce, clearOnFailure])
  return { data, retry, ...status }
}

export function useSwarmBoardStatusFallback(
  groupId: string | undefined, options: { conversationId?: number; enabled?: boolean; allowConversationLookup?: boolean; archivedBefore?: number } = {},
): SwarmBoardFallbackState {
  const { conversationId, archivedBefore, allowConversationLookup } = options
  const enabled = options.enabled !== false && (groupId || (allowConversationLookup && conversationId !== undefined))
  const input = useMemo(() => enabled ? {
    ...(groupId ? { groupId } : {}), ...(archivedBefore !== undefined ? { archivedBefore } : {}),
  } : undefined, [enabled, groupId, archivedBefore])
  const { data, loading, error, retry } = useBoardQuery('board_status', input, conversationId, raw => {
    const view = parseBoardView(raw)
    return view && { view, groupId, conversationId }
  }, true)
  const view = data?.groupId === groupId && data?.conversationId === conversationId ? data?.view : undefined
  return { view, loading, error, reload: retry }
}

export function useSwarmConversationGroupsFallback(
  coordinator: number | undefined, options: { enabled?: boolean } = {},
): SwarmConversationGroupsFallbackState {
  const [selection, setSelection] = useState<{ coordinator?: number; after?: string }>({})
  const after = selection.coordinator === coordinator ? selection.after : undefined
  const input = useMemo(() => options.enabled && coordinator !== undefined
    ? { coordinatorConversationId: coordinator, ...(after ? { afterGroupId: after } : {}) } : undefined, [options.enabled, coordinator, after])
  const { data, loading, error } = useBoardQuery('list_groups', input, coordinator, raw => {
    const groups = parseListGroupsResponse(raw)
    const next = isPlainObject(raw) && typeof raw.nextAfterGroupId === 'string' ? raw.nextAfterGroupId : undefined
    return groups && { coordinator, groups, next }
  })
  const match = input && data?.coordinator === coordinator ? data : undefined
  return {
    groups: match?.groups ?? [], loading, error,
    ...(match?.next && !loading ? { loadOlder: () => setSelection({ coordinator, after: match.next }) } : {}),
    ...(after ? { showLatest: () => setSelection({ coordinator }) } : {}),
  }
}

export const SWARM_INITIAL_POSTS_LIMIT = 20
const EMPTY_BOARD_POSTS: BoardPost[] = []

type BoardPage = NonNullable<ReturnType<typeof parseBoardReadPage>>

export function useSwarmBoardPosts(
  groupId: string | undefined,
  options: { conversationId?: number; headSeq?: number; historyExpanded?: boolean } = {},
): SwarmBoardReadState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { conversationId, historyExpanded, headSeq = 0 } = options
  const [tail, setTail] = useState<BoardPage>(), [older, setOlder] = useState<BoardPage>()
  const [loading, setLoading] = useState(false), [loadingEarlier, setLoadingEarlier] = useState(false)
  const [error, setError] = useState<string>(), [nonce, setNonce] = useState(0)
  const [earlierError, setEarlierError] = useState<string>()
  const session = useRef<{ active: boolean; reading: boolean; earlier?: Promise<BoardPage>; cursor?: number }>({ active: false, reading: false })
  const latest = useRef({ headSeq, historyExpanded })
  latest.current = { headSeq, historyExpanded }

  useEffect(() => {
    const current = { active: true, reading: false }
    session.current = current
    setTail(undefined); setOlder(undefined); setLoading(false); setLoadingEarlier(false); setError(undefined); setEarlierError(undefined)
    return () => { current.active = false }
  }, [groupId, conversationId, ctx])

  const readPage = useCallback(async (params: { limit: number; sinceSeq?: number; beforeSeq?: number }) => {
    const raw = await ctx.callAction('board_read', { groupId, ...params }, { conversationId })
    const page = parseBoardReadPage(raw)
    if (!page || page.groupId !== groupId) throw new Error(panelStatusInvalid(locale))
    return page
  }, [ctx, groupId, conversationId, locale])

  useEffect(() => {
    const current = session.current
    if (!groupId || !headSeq || current.reading) return
    if (current.cursor !== undefined && current.cursor >= headSeq) return
    current.reading = true
    if (current.cursor === undefined) setLoading(true)
    setError(undefined)
    void (async () => {
      do {
        const cursor = current.cursor, target = latest.current.headSeq
        const limit = cursor === undefined ? (latest.current.historyExpanded ? BOARD_WINDOW_POSTS : SWARM_INITIAL_POSTS_LIMIT)
          : Math.min(BOARD_WINDOW_POSTS, Math.max(1, target - cursor))
        const page = await readPage({ limit, ...(cursor !== undefined ? { sinceSeq: cursor } : {}) })
        if (!current.active) return
        const next = page.nextSinceSeq ?? page.posts.at(-1)?.seq
        if (next === undefined || (cursor !== undefined && next <= cursor)) return
        current.cursor = next
        setTail((prev) => ({ ...page, posts: mergeBoardTail(prev?.groupId === groupId ? prev.posts : [], page.posts) }))
      } while (current.cursor < latest.current.headSeq)
    })().catch((err: unknown) => { if (current.active) setError(errText(err)) }).finally(() => {
      current.reading = false
      if (current.active) setLoading(false)
    })
  }, [groupId, headSeq, historyExpanded, nonce, readPage])

  const olderPage = historyExpanded && older?.groupId === groupId ? older : undefined
  const tailPage = tail?.groupId === groupId ? tail : undefined
  const posts = olderPage?.posts ?? tailPage?.posts ?? EMPTY_BOARD_POSTS
  // Backward pages carry their own cursor. The live tail may have evicted older rows.
  const beforeSeq = olderPage ? olderPage.nextBeforeSeq : posts[0]?.seq
  const loadEarlier = useCallback(() => {
    const current = session.current
    if (!groupId || current.earlier || beforeSeq === undefined || beforeSeq <= 1) return
    const request = readPage({ beforeSeq, limit: BOARD_WINDOW_POSTS })
    current.earlier = request
    setLoadingEarlier(true); setEarlierError(undefined)
    void request.then((page) => {
      if (current.active && current.earlier === request) setOlder(page)
    }).catch((err: unknown) => {
      if (current.active && current.earlier === request) setEarlierError(errText(err))
    }).finally(() => {
      if (current.active && current.earlier === request) { current.earlier = undefined; setLoadingEarlier(false) }
    })
  }, [groupId, beforeSeq, readPage])

  const showPage = useCallback((page?: BoardPage) => {
    session.current.earlier = undefined
    setLoadingEarlier(false); setEarlierError(undefined); setOlder(page)
  }, [])
  useEffect(() => { if (!historyExpanded) showPage() }, [historyExpanded, showPage])
  return {
    posts, loading, loadingEarlier, hasEarlier: historyExpanded === true && (beforeSeq ?? 0) > 1,
    error: earlierError ?? error, retry: earlierError ? loadEarlier : () => setNonce(n => n + 1), loadEarlier,
    restorePage: () => showPage(olderPage), ...(olderPage ? { showLatest: () => showPage() } : {}),
  }
}

export function useSwarmBoardPeekPost(
  groupId: string | undefined, targetSeq: number | undefined, options: { conversationId?: number; enabled?: boolean } = {},
): SwarmBoardPeekState {
  const input = useMemo(() => options.enabled && groupId && targetSeq !== undefined
    ? { groupId, seqs: [targetSeq] } : undefined, [options.enabled, groupId, targetSeq])
  const { data, loading, error, retry } = useBoardQuery('board_read', input, options.conversationId, raw => {
    const page = parseBoardReadPage(raw)
    if (!page || page.groupId !== groupId) return undefined
    return { groupId, targetSeq, post: page.posts.find(p => p.seq === targetSeq) }
  })
  const post = data && data.groupId === groupId && data.targetSeq === targetSeq ? data.post : undefined
  return { post, loading, error, retry }
}
