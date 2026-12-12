/**
 * React hook bridging generic `ModelTurnTraceSource` declarations onto the host's
 * multiplexed `sessionDoc` subscription channel (`retainSessionDoc` / `subscribeSessionDoc` /
 * `getSessionDocState`).
 *
 * Isolation guarantee: `archiveDoc` and `liveDoc` are subscribed independently so streaming
 * `liveDoc` updates NEVER invalidate `settled` (preserving `===` memoization on settled
 * timeline items).
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useKeepAliveBoundary, type KeepAliveBoundaryHandle } from '@helmx/ui'
import type { ConversationEntry, ExternalTurnTrace } from '@helmx/protocol/browser'
import { useModelDefaults, useModels, useStoreActions } from '../lib/store-context.js'
import {
  collectSettledExternalTraces,
  resolveConversationTurnTraceSources,
  selectLiveExternalTrace,
} from './external-turn-traces.js'

interface DocTuple {
  readonly pluginId: string
  readonly docName: string
}

const EMPTY_TUPLES: ReadonlyArray<DocTuple> = Object.freeze([])
const EMPTY_VALUES: ReadonlyArray<unknown> = Object.freeze([])

const docValuesCache = new WeakMap<object, { keys: string; values: ReadonlyArray<unknown> }>()

function dedupeTuples(items: ReadonlyArray<DocTuple>): ReadonlyArray<DocTuple> {
  if (items.length === 0) return EMPTY_TUPLES
  const byKey = new Map<string, DocTuple>()
  for (const item of items) {
    const key = `${item.pluginId}\0${item.docName}`
    if (!byKey.has(key)) byKey.set(key, item)
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, tuple]) => tuple)
}

function tuplesSignature(tuples: ReadonlyArray<DocTuple>): string {
  if (tuples.length === 0) return ''
  return tuples.map((t) => `${t.pluginId.length}:${t.pluginId}/${t.docName}`).join('|')
}

/**
 * Keeps the previous `DocTuple[]` reference while its canonical signature is unchanged,
 * preventing `useSyncExternalStore` and `retainSessionDoc` from tearing down & re-subscribing
 * whenever `detailEntries` or `models` changes without altering the resolved `(pluginId, docName)` set.
 */
function useStableDocTuples(rawTuples: ReadonlyArray<DocTuple>): {
  readonly tuples: ReadonlyArray<DocTuple>
  readonly key: string
} {
  const key = tuplesSignature(rawTuples)
  const ref = useRef<{ key: string; tuples: ReadonlyArray<DocTuple> }>({
    key: '',
    tuples: EMPTY_TUPLES,
  })
  if (ref.current.key !== key) {
    ref.current = { key, tuples: key === '' ? EMPTY_TUPLES : rawTuples }
  }
  return ref.current
}

function useSessionDocValues(
  conversationId: number,
  tuples: ReadonlyArray<DocTuple>,
  tuplesKey: string,
  retainAcrossHide: boolean,
): ReadonlyArray<unknown> {
  const boundary = useKeepAliveBoundary()
  const { subscribeSessionDoc, retainSessionDoc, getSessionDocState } = useStoreActions()

  const retainedRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    retainFn: typeof retainSessionDoc
    identity: string
    release: () => void
    reg: { unregister: () => void; touch: () => void }
  } | null>(null)

  useEffect(() => {
    const releaseCurrent = (): void => {
      const current = retainedRef.current
      if (current === null) return
      retainedRef.current = null
      current.reg.unregister()
      current.release()
    }
    if (!retainAcrossHide || boundary === null || conversationId <= 0 || tuples.length === 0) {
      releaseCurrent()
      return
    }
    const identity = `${conversationId}:${tuplesKey}`
    const existing = retainedRef.current
    if (
      existing !== null &&
      existing.boundary === boundary &&
      existing.retainFn === retainSessionDoc &&
      existing.identity === identity
    ) {
      existing.reg.touch()
    } else {
      releaseCurrent()
      const offs = tuples.map((tuple) => retainSessionDoc({ ...tuple, conversationId }))
      const release = (): void => {
        for (const off of offs) off()
      }
      const reg = boundary.registerCleanup(() => {
        if (retainedRef.current?.release === release) {
          retainedRef.current = null
        }
        release()
      })
      retainedRef.current = { boundary, retainFn: retainSessionDoc, identity, release, reg }
    }
    return () => {
      if (boundary.isHidden()) return
      releaseCurrent()
    }
  }, [retainAcrossHide, boundary, retainSessionDoc, conversationId, tuplesKey, tuples])

  const subscribe = useCallback(
    (listener: () => void) => {
      if (conversationId <= 0 || tuples.length === 0) return () => {}
      const offs = tuples.map((tuple) => subscribeSessionDoc({ ...tuple, conversationId }, listener))
      return () => {
        for (const off of offs) off()
      }
    },
    [conversationId, tuples, subscribeSessionDoc],
  )

  const getSnapshot = useCallback((): ReadonlyArray<unknown> => {
    if (conversationId <= 0 || tuples.length === 0) return EMPTY_VALUES
    const values = tuples.map((tuple) => {
      const state = getSessionDocState({ ...tuple, conversationId })
      return state.hasValue ? state.value : undefined
    })
    const cached = docValuesCache.get(subscribe)
    if (
      cached !== undefined &&
      cached.keys === tuplesKey &&
      cached.values.length === values.length &&
      values.every((value, idx) => Object.is(value, cached.values[idx]))
    ) {
      return cached.values
    }
    docValuesCache.set(subscribe, { keys: tuplesKey, values })
    return values
  }, [conversationId, tuples, tuplesKey, getSessionDocState, subscribe])

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export interface UseExternalTurnTracesInput {
  readonly enabled: boolean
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
  enabled,
  conversationId,
  detailEntries,
  modelRefs,
  liveActive,
  liveTaskId,
}: UseExternalTurnTracesInput): ExternalTurnTracesResult {
  const models = useModels()
  const modelDefaults = useModelDefaults()
  const modelRefsKey = modelRefs.map((ref) => ref ?? '').join('\0')

  const sources = useMemo(
    () =>
      enabled
        ? resolveConversationTurnTraceSources({
            detailEntries,
            modelRefs,
            defaultModel: modelDefaults.defaultModel,
            models,
            modelTiers: modelDefaults.modelTiers,
          })
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps -- modelRefsKey captures exact modelRefs elements without caller array allocation churn
    [enabled, detailEntries, modelRefsKey, modelDefaults.defaultModel, models, modelDefaults.modelTiers],
  )

  const rawArchiveTuples = useMemo(
    () => dedupeTuples(sources.map((src) => ({ pluginId: src.pluginId, docName: src.archiveDoc }))),
    [sources],
  )
  const { tuples: archiveTuples, key: archiveKey } = useStableDocTuples(rawArchiveTuples)

  const rawLiveTuples = useMemo(
    () => (liveActive ? dedupeTuples(sources.map((src) => ({ pluginId: src.pluginId, docName: src.liveDoc }))) : EMPTY_TUPLES),
    [liveActive, sources],
  )
  const { tuples: liveTuples, key: liveKey } = useStableDocTuples(rawLiveTuples)

  const archiveValues = useSessionDocValues(conversationId, archiveTuples, archiveKey, true)
  const liveValues = useSessionDocValues(conversationId, liveTuples, liveKey, liveActive)

  const settled = useMemo(() => collectSettledExternalTraces(archiveValues), [archiveValues])
  const live = useMemo(
    () => (liveActive ? selectLiveExternalTrace(liveValues, liveTaskId) : null),
    [liveActive, liveValues, liveTaskId],
  )

  return { settled, live }
}
