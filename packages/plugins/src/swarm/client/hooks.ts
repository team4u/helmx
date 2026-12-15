/**
 * Data hooks for the builtin:swarm client (strict boundary parsing, cancellation-safe).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { usePluginContext, usePluginLocale, useSharedNowMs } from '@helmx/plugin-client'
import {
  parseBoardReadPosts, parseBoardView, parseListGroupsResponse,
  type BoardPost, type BoardViewDoc, type SwarmGroupOption,
} from './board-model.ts'
import { panelStatusInvalid } from './copy.ts'

export { useSharedNowMs as useElapsedNowMs }

function mergePostLists(existing: readonly BoardPost[], incoming: readonly BoardPost[]): BoardPost[] {
  if (incoming.length === 0) return [...existing]
  const bySeq = new Map<number, BoardPost>(existing.map((p) => [p.seq, p]))
  for (const p of incoming) bySeq.set(p.seq, p)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export interface SwarmBoardFallbackState { view: BoardViewDoc | undefined; loading: boolean; error: string | undefined; reload: () => void }
export interface SwarmConversationGroupsFallbackState { groups: SwarmGroupOption[]; loading: boolean; error: string | undefined }
export interface SwarmBoardReadState { posts: BoardPost[]; loading: boolean; loadingEarlier: boolean; hasEarlier: boolean; error: string | undefined; retry: () => void; loadEarlier: () => void }
export interface SwarmBoardPeekState { posts: BoardPost[]; loading: boolean; error: string | undefined; retry: () => void }

export function useSwarmBoardStatusFallback(
  groupId: string | undefined, options: { conversationId?: number; enabled?: boolean; allowConversationLookup?: boolean } = {},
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
    void ctx.callAction('board_status', hasGroupId ? { groupId } : {}, { conversationId: options.conversationId })
      .then((raw) => {
        if (gen.current !== cur) return
        const parsed = parseBoardView(raw)
        if (!parsed) { setError(panelStatusInvalid(locale)); setView(undefined) } else setView(parsed)
      })
      .catch((err: unknown) => { if (gen.current === cur) { setError(errText(err)); setView(undefined) } })
      .finally(() => { if (gen.current === cur) setLoading(false) })
  }, [enabled, groupId, allowLookup, options.conversationId, ctx, locale, nonce])

  return { view, loading, error, reload }
}

export function useSwarmConversationGroupsFallback(
  coordinatorConversationId: number | undefined, options: { enabled?: boolean } = {},
): SwarmConversationGroupsFallbackState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const enabled = options.enabled === true
  const [groups, setGroups] = useState<SwarmGroupOption[]>([])
  const [loading, setLoading] = useState(false), [error, setError] = useState<string | undefined>(undefined)
  const gen = useRef(0), lastConvIdRef = useRef<number | undefined>(coordinatorConversationId)

  useEffect(() => {
    if (lastConvIdRef.current !== coordinatorConversationId) { lastConvIdRef.current = coordinatorConversationId; setGroups([]) }
    if (!enabled || coordinatorConversationId === undefined) { gen.current += 1; setGroups([]); setLoading(false); setError(undefined); return }
    const cur = ++gen.current
    setLoading(true); setError(undefined)
    void ctx.callAction('list_groups', { coordinatorConversationId }, { conversationId: coordinatorConversationId })
      .then((raw) => {
        if (gen.current !== cur) return
        const parsed = parseListGroupsResponse(raw)
        if (!parsed) { setError(panelStatusInvalid(locale)); setGroups([]) } else setGroups(parsed)
      })
      .catch((err: unknown) => { if (gen.current === cur) { setError(errText(err)); setGroups([]) } })
      .finally(() => { if (gen.current === cur) setLoading(false) })
  }, [enabled, coordinatorConversationId, ctx, locale])

  return { groups, loading, error }
}

export const SWARM_INITIAL_POSTS_LIMIT = 20
const EMPTY_BOARD_POSTS: BoardPost[] = []

export function useSwarmBoardPosts(
  groupId: string | undefined,
  options: {
    conversationId?: number
    headSeq?: number
    live?: boolean
    historyExpanded?: boolean
    seedPosts?: readonly BoardPost[]
  } = {},
): SwarmBoardReadState {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const headSeq = options.headSeq ?? 0
  const live = options.live === true
  const historyExpanded = options.historyExpanded === true
  const [postsState, setPostsState] = useState<{ groupId: string | undefined; posts: BoardPost[] }>({ groupId: undefined, posts: EMPTY_BOARD_POSTS })
  const posts = postsState.groupId === groupId ? postsState.posts : EMPTY_BOARD_POSTS
  const [loading, setLoading] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false), [earlierExhausted, setEarlierExhausted] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined), [nonce, setNonce] = useState(0)
  const gen = useRef(0), earlierGen = useRef(0), lastGroupId = useRef<string | undefined>(undefined)
  const initializedRef = useRef(false), syncedHeadSeqRef = useRef(0), expandedFetchedRef = useRef(false)

  const mergeForGroup = useCallback((targetGroupId: string, incoming: readonly BoardPost[]) => {
    setPostsState((prev) => ({
      groupId: targetGroupId,
      posts: mergePostLists(prev.groupId === targetGroupId ? prev.posts : EMPTY_BOARD_POSTS, incoming),
    }))
  }, [])

  const retry = useCallback(() => {
    if (!initializedRef.current) syncedHeadSeqRef.current = 0
    expandedFetchedRef.current = false
    setEarlierExhausted(false)
    setNonce((n) => n + 1)
  }, [])

  // Reset state whenever switching groups.
  useEffect(() => {
    if (lastGroupId.current === groupId) return
    lastGroupId.current = groupId
    initializedRef.current = false
    syncedHeadSeqRef.current = 0
    expandedFetchedRef.current = false
    gen.current += 1
    earlierGen.current += 1
    setPostsState({ groupId, posts: EMPTY_BOARD_POSTS })
    setError(undefined)
    setLoading(false)
    setLoadingEarlier(false)
    setEarlierExhausted(false)
  }, [groupId])

  // Live group: initial tail read + incremental `sinceSeq` forward fetch whenever `headSeq` advances.
  useEffect(() => {
    if (!live || !groupId) return
    if (headSeq <= 0) {
      initializedRef.current = true
      syncedHeadSeqRef.current = 0
      setLoading(false)
      setError(undefined)
      return
    }
    const isInitial = !initializedRef.current
    if (!isInitial && headSeq <= syncedHeadSeqRef.current) return
    const cur = ++gen.current, targetGroupId = groupId
    if (isInitial) setLoading(true)
    setError(undefined)
    const params = isInitial
      ? { groupId: targetGroupId, limit: historyExpanded ? 200 : SWARM_INITIAL_POSTS_LIMIT }
      : { groupId: targetGroupId, sinceSeq: syncedHeadSeqRef.current, limit: Math.min(200, Math.max(1, headSeq - syncedHeadSeqRef.current)) }
    void ctx.callAction('board_read', params, { conversationId: options.conversationId })
      .then((raw) => {
        if (gen.current !== cur || lastGroupId.current !== targetGroupId) return
        const parsed = parseBoardReadPosts(raw)
        if (!parsed) {
          setError(panelStatusInvalid(locale))
          return
        }
        initializedRef.current = true
        const latestReturned = parsed.length > 0 ? parsed[parsed.length - 1]!.seq : 0
        syncedHeadSeqRef.current = Math.max(syncedHeadSeqRef.current, headSeq, latestReturned)
        if (isInitial && historyExpanded) expandedFetchedRef.current = true
        mergeForGroup(targetGroupId, parsed)
      })
      .catch((err: unknown) => {
        if (gen.current === cur && lastGroupId.current === targetGroupId) setError(errText(err))
      })
      .finally(() => {
        if (gen.current === cur && isInitial) setLoading(false)
      })
  }, [live, groupId, headSeq, historyExpanded, options.conversationId, ctx, locale, nonce, mergeForGroup])

  const seedFirstSeq = options.seedPosts && options.seedPosts.length > 0 ? options.seedPosts[0]!.seq : undefined
  const loadedFirstSeq = posts.length > 0 ? posts[0]!.seq : undefined
  const minSeq = loadedFirstSeq !== undefined && seedFirstSeq !== undefined
    ? Math.min(loadedFirstSeq, seedFirstSeq)
    : (loadedFirstSeq ?? seedFirstSeq)
  const seedCount = options.seedPosts?.length ?? 0

  // Expanding history: backfill earlier posts when the initial window or fallback snapshot is shorter than `headSeq`.
  useEffect(() => {
    if (!historyExpanded || !groupId || headSeq <= 0 || expandedFetchedRef.current || earlierExhausted) return
    if (live) {
      if (!initializedRef.current) return
      if (minSeq !== undefined && minSeq <= 1) { expandedFetchedRef.current = true; return }
    } else if (seedCount >= headSeq && minSeq === 1) {
      expandedFetchedRef.current = true
      return
    }
    const cur = ++earlierGen.current, targetGroupId = groupId
    const params = live && minSeq !== undefined && minSeq > 1
      ? (() => { const limit = Math.min(200, minSeq - 1); return { groupId: targetGroupId, sinceSeq: Math.max(0, minSeq - 1 - limit), limit } })()
      : { groupId: targetGroupId, limit: 200 }
    setLoading(true)
    setError(undefined)
    void ctx.callAction('board_read', params, { conversationId: options.conversationId })
      .then((raw) => {
        if (earlierGen.current !== cur || lastGroupId.current !== targetGroupId) return
        const parsed = parseBoardReadPosts(raw)
        if (!parsed) setError(panelStatusInvalid(locale))
        else {
          expandedFetchedRef.current = true
          if (live && minSeq !== undefined && (parsed.length === 0 || parsed[0]!.seq >= minSeq)) setEarlierExhausted(true)
          mergeForGroup(targetGroupId, parsed)
        }
      })
      .catch((err: unknown) => {
        if (earlierGen.current === cur && lastGroupId.current === targetGroupId) setError(errText(err))
      })
      .finally(() => {
        if (earlierGen.current === cur) setLoading(false)
      })
  }, [historyExpanded, live, groupId, headSeq, minSeq, seedCount, earlierExhausted, options.conversationId, ctx, locale, nonce, mergeForGroup])

  const hasEarlier = historyExpanded && !earlierExhausted && minSeq !== undefined && minSeq > 1 && headSeq > Math.max(posts.length, seedCount)

  const loadEarlier = useCallback(() => {
    if (!groupId || loadingEarlier || loading || minSeq === undefined || minSeq <= 1) return
    const limit = Math.min(200, minSeq - 1), sinceSeq = Math.max(0, minSeq - 1 - limit)
    const cur = ++earlierGen.current, targetGroupId = groupId
    setLoadingEarlier(true); setError(undefined)
    void ctx.callAction('board_read', { groupId: targetGroupId, sinceSeq, limit }, { conversationId: options.conversationId })
      .then((raw) => {
        if (earlierGen.current !== cur || lastGroupId.current !== targetGroupId) return
        const parsed = parseBoardReadPosts(raw)
        if (!parsed) setError(panelStatusInvalid(locale))
        else if (parsed.length === 0 || parsed[0]!.seq >= minSeq) setEarlierExhausted(true)
        else mergeForGroup(targetGroupId, parsed)
      })
      .catch((err: unknown) => { if (earlierGen.current === cur && lastGroupId.current === targetGroupId) setError(errText(err)) })
      .finally(() => { if (earlierGen.current === cur) setLoadingEarlier(false) })
  }, [groupId, loadingEarlier, loading, minSeq, ctx, options.conversationId, locale, mergeForGroup])

  return { posts, loading, loadingEarlier, hasEarlier, error, retry, loadEarlier }
}

export function useSwarmBoardPeekPost(
  groupId: string | undefined, targetSeq: number | undefined, options: { conversationId?: number; enabled?: boolean } = {},
): SwarmBoardPeekState {
  const ctx = usePluginContext(), locale = usePluginLocale(), enabled = options.enabled === true
  const [posts, setPosts] = useState<BoardPost[]>([]), [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined), [nonce, setNonce] = useState(0)
  const gen = useRef(0), lastGroupId = useRef<string | undefined>(undefined), attempted = useRef(new Set<number>())

  const retry = useCallback(() => { if (targetSeq !== undefined) attempted.current.delete(targetSeq); setError(undefined); setNonce((n) => n + 1) }, [targetSeq])

  useEffect(() => {
    if (lastGroupId.current !== groupId) { lastGroupId.current = groupId; attempted.current.clear(); gen.current += 1; setPosts([]); setError(undefined); setLoading(false) }
    if (!enabled || !groupId || targetSeq === undefined) { setLoading(false); setError(undefined); return }
    if (attempted.current.has(targetSeq)) return
    const cur = ++gen.current, seq = targetSeq
    setLoading(true); setError(undefined)
    void ctx.callAction('board_read', { groupId, seqs: [seq] }, { conversationId: options.conversationId })
      .then((raw) => {
        if (gen.current !== cur) return
        const parsed = parseBoardReadPosts(raw)
        if (!parsed) setError(panelStatusInvalid(locale))
        else { attempted.current.add(seq); if (parsed.length > 0) setPosts((prev) => mergePostLists(prev, parsed)) }
      })
      .catch((err: unknown) => { if (gen.current === cur) setError(errText(err)) })
      .finally(() => { if (gen.current === cur) setLoading(false) })
  }, [enabled, groupId, targetSeq, options.conversationId, ctx, locale, nonce])

  return { posts, loading, error, retry }
}
