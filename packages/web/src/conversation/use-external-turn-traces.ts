/** React hook bridging `ModelTurnTraceSource` onto multiplexed `sessionDoc` subscriptions. */
import { useMemo } from 'react'
import type { ConversationEntry, ExternalTurnTrace } from '@helmx/protocol/browser'
import { useModelDefaults, useModels } from '../lib/store-context.js'
import { collectSettledExternalTraces, resolveConversationTurnTraceSources, selectLiveExternalTrace } from './external-turn-traces.js'
import { EMPTY_TUPLES, useSessionDocSnapshots, type DocState, type DocTuple } from './use-session-doc-snapshots.js'

const selectValue = (state: DocState) => state.hasValue ? state.value : undefined

function dedupeTuples(items: ReadonlyArray<DocTuple>): ReadonlyArray<DocTuple> {
  if (items.length === 0) return EMPTY_TUPLES
  const byKey = new Map<string, DocTuple>()
  for (const item of items) {
    const key = `${item.pluginId}\0${item.docName}`
    if (!byKey.has(key)) byKey.set(key, item)
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, tuple]) => tuple)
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
  const archiveTuples = useMemo(() => dedupeTuples(sources.map((s) => ({ pluginId: s.pluginId, docName: s.archiveDoc }))), [sources])
  const liveTuples = useMemo(() => (liveActive ? dedupeTuples(sources.map((s) => ({ pluginId: s.pluginId, docName: s.liveDoc }))) : EMPTY_TUPLES), [liveActive, sources])

  const id = conversationId <= 0 ? undefined : conversationId
  const archiveValues = useSessionDocSnapshots(id, archiveTuples, selectValue)
  const liveValues = useSessionDocSnapshots(id, liveTuples, selectValue)

  const settled = useMemo(() => collectSettledExternalTraces(archiveValues), [archiveValues])
  const live = useMemo(() => (liveActive ? selectLiveExternalTrace(liveValues, liveTaskId) : null), [liveActive, liveValues, liveTaskId])
  return { settled, live }
}
