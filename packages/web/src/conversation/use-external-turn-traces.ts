/** React hook bridging `ModelTurnTraceSource` onto multiplexed `sessionDoc` subscriptions. */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '@helmx/ui'
import type { ConversationEntry, ExternalTurnTrace } from '@helmx/protocol/browser'
import { useModelDefaults, useModels, useStoreActions } from '../lib/store-context.js'
import { collectSettledExternalTraces, resolveConversationTurnTraceSources, selectLiveExternalTrace } from './external-turn-traces.js'

interface DocTuple { readonly pluginId: string; readonly docName: string }
const EMPTY_TUPLES: ReadonlyArray<DocTuple> = Object.freeze([])
const EMPTY_VALUES: ReadonlyArray<unknown> = Object.freeze([])

function dedupeTuples(items: ReadonlyArray<DocTuple>): ReadonlyArray<DocTuple> {
  if (items.length === 0) return EMPTY_TUPLES
  const byKey = new Map<string, DocTuple>()
  for (const item of items) {
    const key = `${item.pluginId}\0${item.docName}`
    if (!byKey.has(key)) byKey.set(key, item)
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, tuple]) => tuple)
}

function useStableDocTuples(rawTuples: ReadonlyArray<DocTuple>): ReadonlyArray<DocTuple> {
  const key = rawTuples.map((t) => `${t.pluginId.length}:${t.pluginId}/${t.docName}`).join('|')
  const ref = useRef<{ key: string; tuples: ReadonlyArray<DocTuple> }>({ key: '', tuples: EMPTY_TUPLES })
  if (ref.current.key !== key) ref.current = { key, tuples: key === '' ? EMPTY_TUPLES : rawTuples }
  return ref.current.tuples
}

function useSessionDocValues(conversationId: number, tuples: ReadonlyArray<DocTuple>, retainAcrossHide: boolean): ReadonlyArray<unknown> {
  const boundary = useKeepAliveBoundary()
  const { subscribeSessionDoc, retainSessionDoc, getSessionDocState } = useStoreActions()
  const retained = useRef<{
    conversationId: number; tuples: ReadonlyArray<DocTuple>; retain: typeof retainSessionDoc; release: () => void
  } | null>(null)
  const releaseCurrent = useCallback(() => {
    const previous = retained.current
    retained.current = null
    previous?.release()
  }, [])
  useKeepAliveCleanup(releaseCurrent)

  useEffect(() => {
    const previous = retained.current
    if (!retainAcrossHide || boundary === null || conversationId <= 0 || tuples.length === 0) {
      releaseCurrent()
      return
    }
    if (previous?.conversationId === conversationId && previous.tuples === tuples && previous.retain === retainSessionDoc) return
    releaseCurrent()
    const releases = tuples.map((tuple) => retainSessionDoc({ ...tuple, conversationId }))
    retained.current = { conversationId, tuples, retain: retainSessionDoc, release: () => { for (const release of releases) release() } }
  }, [retainAcrossHide, boundary, retainSessionDoc, conversationId, tuples, releaseCurrent])

  const subscribe = useCallback((listener: () => void) => {
    if (conversationId <= 0 || tuples.length === 0) return () => {}
    const offs = tuples.map((tuple) => subscribeSessionDoc({ ...tuple, conversationId }, listener))
    return () => { for (const off of offs) off() }
  }, [conversationId, tuples, subscribeSessionDoc])

  const getSnapshot = useMemo(() => {
    let previous = EMPTY_VALUES
    return (): ReadonlyArray<unknown> => {
      if (conversationId <= 0 || tuples.length === 0) return EMPTY_VALUES
      const values = tuples.map((tuple) => {
        const state = getSessionDocState({ ...tuple, conversationId })
        return state.hasValue ? state.value : undefined
      })
      if (previous.length !== values.length || values.some((value, index) => !Object.is(value, previous[index]))) previous = values
      return previous
    }
  }, [conversationId, tuples, getSessionDocState])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export interface UseExternalTurnTracesInput {
  readonly conversationId: number
  readonly detailEntries: ReadonlyArray<ConversationEntry>
  readonly modelRefs: ReadonlyArray<string | undefined>
  readonly liveActive: boolean
  readonly liveTaskId?: number
}

export interface ExternalTurnTracesResult {
  readonly settled: ReadonlyArray<ExternalTurnTrace> | undefined
  readonly live: ExternalTurnTrace | null
}

export function useExternalTurnTraces({
  conversationId, detailEntries, modelRefs, liveActive, liveTaskId,
}: UseExternalTurnTracesInput): ExternalTurnTracesResult {
  const models = useModels()
  const modelDefaults = useModelDefaults()
  const modelRefsKey = modelRefs.map((ref) => ref ?? '').join('\0')
  const sources = useMemo(
    () => resolveConversationTurnTraceSources({ detailEntries, modelRefs, defaultModel: modelDefaults.defaultModel, models, modelTiers: modelDefaults.modelTiers }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- modelRefsKey captures exact modelRefs elements
    [detailEntries, modelRefsKey, modelDefaults.defaultModel, models, modelDefaults.modelTiers],
  )
  const rawArchiveTuples = useMemo(() => dedupeTuples(sources.map((s) => ({ pluginId: s.pluginId, docName: s.archiveDoc }))), [sources])
  const archiveTuples = useStableDocTuples(rawArchiveTuples)
  const rawLiveTuples = useMemo(() => (liveActive ? dedupeTuples(sources.map((s) => ({ pluginId: s.pluginId, docName: s.liveDoc }))) : EMPTY_TUPLES), [liveActive, sources])
  const liveTuples = useStableDocTuples(rawLiveTuples)

  const archiveValues = useSessionDocValues(conversationId, archiveTuples, true)
  const liveValues = useSessionDocValues(conversationId, liveTuples, liveActive)

  const settled = useMemo(() => collectSettledExternalTraces(archiveValues), [archiveValues])
  const live = useMemo(() => (liveActive ? selectLiveExternalTrace(liveValues, liveTaskId) : null), [liveActive, liveValues, liveTaskId])
  return { settled, live }
}
