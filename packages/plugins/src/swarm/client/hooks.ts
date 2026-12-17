/**
 * Data hooks for the builtin:swarm client (strict boundary parsing, cancellation-safe).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { usePluginContext, usePluginLocale, useSharedNowMs } from '@helmx/plugin-client'
import {
  isPlainObject, parseBoardReadPage, parseBoardView, parseListGroupsResponse,
  type BoardPost, type BoardViewDoc, type SwarmGroupOption,
} from './board-model.ts'
import { panelStatusInvalid } from './copy.ts'

export { useSharedNowMs as useElapsedNowMs }

const BOARD_WINDOW_BYTES = 256 * 1024
const BOARD_WINDOW_POSTS = 200
const postEncoder = new TextEncoder()

function mergeBoardTail(existing: readonly BoardPost[], incoming: readonly BoardPost[]): BoardPost[] {
  const bySeq = new Map(existing.map((post) => [post.seq, post]))
  for (const post of incoming) bySeq.set(post.seq, post)
  const sorted = Array.from(bySeq.values()).sort((a, b) => b.seq - a.seq)
  const retained: BoardPost[] = []
  let bytes = 0
  for (const post of sorted) {
    bytes += postEncoder.encode(JSON.stringify(post)).length + 1
    if (retained.length >= BOARD_WINDOW_POSTS || bytes > BOARD_WINDOW_BYTES) break
    retained.push(post)
  }
  return retained.reverse()
}
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export interface SwarmBoardFallbackState { view: BoardViewDoc | undefined; loading: boolean; error: string | undefined; reload: () => void }
export interface SwarmConversationGroupsFallbackState { groups: SwarmGroupOption[]; loading: boolean; error: string | undefined; loadOlder?: () => void; showLatest?: () => void }
export interface SwarmBoardReadState { posts: readonly BoardPost[]; loading: boolean; loadingEarlier: boolean; hasEarlier: boolean; error: string | undefined; retry: () => void; loadEarlier: () => void; showLatest?: () => void }
export interface SwarmBoardPeekState { posts: BoardPost[]; loading: boolean; error: string | undefined; retry: () => void }

export function useSwarmBoardStatusFallback(
  groupId: string | undefined, options: { conversationId?: number; enabled?: boolean; allowConversationLookup?: boolean; archivedBefore?: number } = {},
): SwarmBoardFallbackState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const enabled = options.enabled !== false, allowLookup = options.allowConversationLookup === true
  const [view, setView] = useState<BoardViewDoc | undefined>(undefined)
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | undefined>(undefined), [nonce, setNonce] = useState(0)
  const gen = useRef(0), lastTargetRef = useRef<{ groupId?: string; conversationId?: number }>({ groupId, conversationId: options.conversationId })
  const reload = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    if (lastTargetRef.current.groupId !== groupId || lastTargetRef.current.conversationId !== options.conversationId) {
      lastTargetRef.current = { groupId, conversationId: options.conversationId }; setView(undefined)
    }
    const hasGroupId = Boolean(groupId)
    if (!enabled || (!hasGroupId && !(allowLookup && options.conversationId !== undefined))) {
      gen.current += 1; setView(undefined); setError(undefined); setLoading(false); return
    }
    const cur = ++gen.current
    setLoading(true); setError(undefined)
    void ctx.callAction('board_status', { ...(hasGroupId ? { groupId } : {}), ...(options.archivedBefore !== undefined ? { archivedBefore: options.archivedBefore } : {}) }, { conversationId: options.conversationId })
      .then((raw) => {
        if (gen.current !== cur) return
        const parsed = parseBoardView(raw)
        if (!parsed) { setError(panelStatusInvalid(locale)); setView(undefined) } else setView(parsed)
      })
      .catch((err: unknown) => { if (gen.current === cur) { setError(errText(err)); setView(undefined) } })
      .finally(() => { if (gen.current === cur) setLoading(false) })
  }, [enabled, groupId, allowLookup, options.conversationId, options.archivedBefore, ctx, locale, nonce])

  return { view, loading, error, reload }
}

export function useSwarmConversationGroupsFallback(
  coordinatorConversationId: number | undefined, options: { enabled?: boolean } = {},
): SwarmConversationGroupsFallbackState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const enabled = options.enabled === true
  const [selection, setSelection] = useState<{ coordinator?: number; after?: string }>({})
  const after = selection.coordinator === coordinatorConversationId ? selection.after : undefined
  const [page, setPage] = useState<{ coordinator: number; groups: SwarmGroupOption[]; next?: string }>()
  const [loading, setLoading] = useState(false), [error, setError] = useState<string>()

  useEffect(() => {
    if (!enabled || coordinatorConversationId === undefined) { setLoading(false); setError(undefined); return }
    const coordinator = coordinatorConversationId
    let active = true
    setLoading(true); setError(undefined)
    void ctx.callAction('list_groups', { coordinatorConversationId: coordinator, ...(after ? { afterGroupId: after } : {}) }, { conversationId: coordinator })
      .then((raw) => {
        if (!active) return
        const parsed = parseListGroupsResponse(raw)
        if (!parsed) throw new Error(panelStatusInvalid(locale))
        setPage({ coordinator, groups: parsed, ...(isPlainObject(raw) && typeof raw.nextAfterGroupId === 'string' ? { next: raw.nextAfterGroupId } : {}) })
      })
      .catch((err: unknown) => { if (active) setError(errText(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [enabled, coordinatorConversationId, ctx, locale, after])

  const match = enabled && page && page.coordinator === coordinatorConversationId ? page : undefined
  return {
    groups: match?.groups ?? [], loading, error,
    ...(match?.next && !loading ? { loadOlder: () => setSelection({ coordinator: coordinatorConversationId, after: match.next }) } : {}),
    ...(after ? { showLatest: () => setSelection({ coordinator: coordinatorConversationId }) } : {}),
  }
}

export const SWARM_INITIAL_POSTS_LIMIT = 20
const EMPTY_BOARD_POSTS: BoardPost[] = []

type BoardPage = NonNullable<ReturnType<typeof parseBoardReadPage>>

export function useSwarmBoardPosts(
  groupId: string | undefined,
  options: { conversationId?: number; headSeq?: number; live?: boolean; historyExpanded?: boolean; seedPosts?: readonly BoardPost[] } = {},
): SwarmBoardReadState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const { conversationId, live, historyExpanded, seedPosts, headSeq = 0 } = options
  const [tail, setTail] = useState<BoardPage>(), [older, setOlder] = useState<BoardPage>()
  const [loading, setLoading] = useState(false), [loadingEarlier, setLoadingEarlier] = useState(false)
  const [error, setError] = useState<string>(), [nonce, setNonce] = useState(0)
  const session = useRef<{ active: boolean; reading: boolean; earlier: boolean; cursor?: number }>({ active: false, reading: false, earlier: false })
  const latest = useRef({ headSeq, historyExpanded })
  latest.current = { headSeq, historyExpanded }

  useEffect(() => {
    const current = { active: true, reading: false, earlier: false }
    session.current = current
    setTail(undefined); setOlder(undefined); setLoading(false); setLoadingEarlier(false); setError(undefined)
    return () => { current.active = false }
  }, [groupId, conversationId, live, ctx])

  const readPage = useCallback(async (params: { limit: number; sinceSeq?: number; beforeSeq?: number }) => {
    const raw = await ctx.callAction('board_read', { groupId, ...params }, { conversationId })
    const page = parseBoardReadPage(raw)
    if (!page || page.groupId !== groupId) throw new Error(panelStatusInvalid(locale))
    return page
  }, [ctx, groupId, conversationId, locale])

  useEffect(() => {
    const current = session.current
    if (!groupId || !headSeq || current.reading || (!live && !historyExpanded)) return
    if (current.cursor !== undefined && (!live || current.cursor >= headSeq)) return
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
      } while (live && current.cursor < latest.current.headSeq)
    })().catch((err: unknown) => { if (current.active) setError(errText(err)) }).finally(() => {
      current.reading = false
      if (current.active) setLoading(false)
    })
  }, [groupId, headSeq, live, historyExpanded, nonce, readPage])

  const olderPage = historyExpanded && older?.groupId === groupId ? older : undefined
  const tailPage = tail?.groupId === groupId ? tail : undefined
  const posts = olderPage?.posts ?? tailPage?.posts ?? seedPosts ?? EMPTY_BOARD_POSTS
  // Backward pages carry their own cursor. The live tail may have evicted older rows.
  const beforeSeq = olderPage ? olderPage.nextBeforeSeq : posts[0]?.seq
  const loadEarlier = useCallback(() => {
    const current = session.current
    if (!groupId || current.earlier || beforeSeq === undefined || beforeSeq <= 1) return
    current.earlier = true; setLoadingEarlier(true); setError(undefined)
    void readPage({ beforeSeq, limit: BOARD_WINDOW_POSTS })
      .then((page) => { if (current.active) setOlder(page) })
      .catch((err: unknown) => { if (current.active) setError(errText(err)) })
      .finally(() => { current.earlier = false; if (current.active) setLoadingEarlier(false) })
  }, [groupId, beforeSeq, readPage])

  useEffect(() => { if (!historyExpanded) setOlder(undefined) }, [historyExpanded])
  const retry = useCallback(() => setNonce((n) => n + 1), [])
  return { posts, loading, loadingEarlier, hasEarlier: historyExpanded === true && (beforeSeq ?? 0) > 1,
    error, retry, loadEarlier, ...(olderPage ? { showLatest: () => setOlder(undefined) } : {}) }
}

export function useSwarmBoardPeekPost(
  groupId: string | undefined, targetSeq: number | undefined, options: { conversationId?: number; enabled?: boolean } = {},
): SwarmBoardPeekState {
  const ctx = usePluginContext(), locale = usePluginLocale(), enabled = options.enabled === true
  const [result, setResult] = useState<{ groupId: string; seq: number; posts: BoardPost[] }>()
  const [loading, setLoading] = useState(false), [error, setError] = useState<string>(), [nonce, setNonce] = useState(0)
  const retry = useCallback(() => setNonce((n) => n + 1), [])

  useEffect(() => {
    if (!enabled || !groupId || targetSeq === undefined) { setLoading(false); setError(undefined); return }
    let active = true
    setLoading(true); setError(undefined)
    void ctx.callAction('board_read', { groupId, seqs: [targetSeq] }, { conversationId: options.conversationId })
      .then((raw) => {
        if (!active) return
        const page = parseBoardReadPage(raw)
        if (!page || page.groupId !== groupId) setError(panelStatusInvalid(locale))
        else setResult({ groupId, seq: targetSeq, posts: page.posts.filter((p) => p.seq === targetSeq) })
      })
      .catch((err: unknown) => { if (active) setError(errText(err)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [enabled, groupId, targetSeq, options.conversationId, ctx, locale, nonce])

  const posts = result && result.groupId === groupId && result.seq === targetSeq ? result.posts : EMPTY_BOARD_POSTS
  return { posts, loading, error, retry }
}
