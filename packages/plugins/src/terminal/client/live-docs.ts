/**
 * The single browser-side data flow for `builtin:terminal`: public plugin docs (`sessions`,
 * `summary`, `presets`, `preferences`) + shared runtime details store (`list` + WS `runtime` frames)
 * -> parsed domain state shared by the screen, the conversation workbench, and the host slots.
 * Pure TypeScript module (hooks only; Fast Refresh safe).
 */
import { useMemo, useSyncExternalStore } from 'react'
import { usePluginDoc } from '@helmx/plugin-client'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  parsePresetsDoc,
  parseSessionsDoc,
  parseSummaryDoc,
  parseTerminalListRuntimeDetails,
  synthesizeTerminalList,
  type TerminalAgentSignal,
  type TerminalListItem,
  type TerminalPreset,
  type TerminalRuntimeDetail,
  type TerminalSession,
  type TerminalSummaryEntry,
} from './types.ts'
import { TERMINAL_PREFERENCES_DOC, parsePreferencesDoc, type TerminalPreferencesDoc } from './keybindings.ts'

export interface TerminalLiveDocs {
  /** Raw doc values (`undefined` until hydrated) for load-state gating. */
  rawSessions: unknown
  rawSummary: unknown
  sessions: TerminalSession[]
  summaryAttentionCount: number
  summaryById: ReadonlyMap<string, TerminalSummaryEntry>
  presets: TerminalPreset[]
}

export type TerminalActionCaller = (actionId: string, input: Record<string, unknown>) => Promise<unknown>

// ---------------------------------------------------------------------------
// Shared browser-side runtime details store (across KeepAlive tabs & workbench)
// ---------------------------------------------------------------------------

let runtimeSnapshot: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
const runtimeListeners = new Set<() => void>()
let inFlightListPromise: Promise<void> | null = null
let inFlightRawSessions: unknown = Symbol('inflight-sessions')
let inFlightRawSummary: unknown = Symbol('inflight-summary')
let pendingListRequest: {
  callAction: TerminalActionCaller
  rawSessions?: unknown
  rawSummary?: unknown
} | null = null
let lastListHydratedAt = 0
let lastHydratedRawSessions: unknown = Symbol('unhydrated-sessions')
let lastHydratedRawSummary: unknown = Symbol('unhydrated-summary')
let runtimeStoreEpoch = 0

function notifyRuntimeListeners(): void {
  for (const listener of runtimeListeners) listener()
}

function isSameAgentSignal(a: TerminalAgentSignal | undefined, b: TerminalAgentSignal | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.kind === b.kind &&
    a.source === b.source &&
    a.confidence === b.confidence &&
    a.summary === b.summary &&
    a.updatedAt === b.updatedAt
  )
}

function isSameRuntimeDetail(a: TerminalRuntimeDetail | undefined, b: TerminalRuntimeDetail | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.id === b.id &&
    a.processState === b.processState &&
    isSameAgentSignal(a.agentSignal, b.agentSignal) &&
    a.unreadAttention === b.unreadAttention &&
    a.attachedClients === b.attachedClients &&
    a.foregroundCommand === b.foregroundCommand &&
    a.activeProcess === b.activeProcess &&
    a.paneTitle === b.paneTitle &&
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.exitCode === b.exitCode &&
    a.lastActivityAt === b.lastActivityAt &&
    a.errorMessage === b.errorMessage &&
    a.nodeOnline === b.nodeOnline
  )
}

function mergeRuntimeDetail(
  existing: TerminalRuntimeDetail | undefined,
  incoming: TerminalRuntimeDetail,
): TerminalRuntimeDetail {
  const merged: TerminalRuntimeDetail = { ...incoming }
  // Preserve `nodeOnline` across WS `runtime` frames (which do not carry node online status).
  if (merged.nodeOnline === undefined && existing?.nodeOnline !== undefined) {
    merged.nodeOnline = existing.nodeOnline
  }
  // Keep `lastActivityAt` monotonic so an in-flight `list` response cannot regress a fresher WS frame.
  if (
    existing?.lastActivityAt !== undefined &&
    (merged.lastActivityAt === undefined || existing.lastActivityAt > merged.lastActivityAt)
  ) {
    merged.lastActivityAt = existing.lastActivityAt
  }
  return merged
}

function subscribeRuntimeDetails(listener: () => void): () => void {
  runtimeListeners.add(listener)
  return () => {
    runtimeListeners.delete(listener)
  }
}

function getRuntimeDetailsSnapshot(): ReadonlyMap<string, TerminalRuntimeDetail> {
  return runtimeSnapshot
}

/** Subscribe to the shared per-terminal runtime details map (`lastActivityAt`, `foregroundCommand`, `exitCode`, etc.). */
export function useTerminalRuntimeDetails(): ReadonlyMap<string, TerminalRuntimeDetail> {
  return useSyncExternalStore(subscribeRuntimeDetails, getRuntimeDetailsSnapshot, getRuntimeDetailsSnapshot)
}

/** Upsert one terminal's live runtime detail (e.g. from a WebSocket `runtime` frame) into the shared store. */
export function updateTerminalRuntimeDetail(detail: TerminalRuntimeDetail): void {
  const existing = runtimeSnapshot.get(detail.id)
  const merged = mergeRuntimeDetail(existing, detail)
  if (isSameRuntimeDetail(existing, merged)) return
  const next = new Map(runtimeSnapshot)
  next.set(detail.id, merged)
  runtimeSnapshot = next
  notifyRuntimeListeners()
}

function applyRuntimeListResponse(res: unknown): void {
  const hasItemsArray =
    res !== null && typeof res === 'object' && Array.isArray((res as Record<string, unknown>)['items'])
  if (!hasItemsArray) return
  const details = parseTerminalListRuntimeDetails(res)
  const next = new Map<string, TerminalRuntimeDetail>()
  let changed = details.length !== runtimeSnapshot.size
  for (const detail of details) {
    const existing = runtimeSnapshot.get(detail.id)
    const merged = mergeRuntimeDetail(existing, detail)
    next.set(detail.id, merged)
    if (!changed && !isSameRuntimeDetail(existing, merged)) changed = true
  }
  if (!changed) return
  runtimeSnapshot = next
  notifyRuntimeListeners()
}

/**
 * Single-flight hydration of all terminals' runtime details via `builtin:terminal.list`.
 * - Deduplicates concurrent callers across mounted tabs / workbench panels;
 * - Automatically detects when `rawSessions` or `rawSummary` advanced past the last hydrated snapshot;
 * - When `force` (or a doc change) arrives while a fetch is in flight, queues at most one follow-up fetch;
 * - When neither `force` nor doc change applies and `minIntervalMs` has not elapsed, skips the fetch.
 */
export function hydrateTerminalRuntimeList(
  callAction: TerminalActionCaller,
  options?: { force?: boolean; minIntervalMs?: number; rawSessions?: unknown; rawSummary?: unknown },
): Promise<void> {
  const hasDocRefs = options !== undefined && ('rawSessions' in options || 'rawSummary' in options)
  const comparedSessions = inFlightListPromise !== null ? inFlightRawSessions : lastHydratedRawSessions
  const comparedSummary = inFlightListPromise !== null ? inFlightRawSummary : lastHydratedRawSummary
  const docsChanged =
    hasDocRefs && (options.rawSessions !== comparedSessions || options.rawSummary !== comparedSummary)
  const force = options?.force === true || docsChanged
  const minIntervalMs = options?.minIntervalMs ?? 0

  if (inFlightListPromise !== null) {
    if (force) {
      pendingListRequest = {
        callAction,
        ...(hasDocRefs ? { rawSessions: options.rawSessions, rawSummary: options.rawSummary } : {}),
      }
    }
    return inFlightListPromise
  }
  if (!force && minIntervalMs > 0 && lastListHydratedAt > 0 && Date.now() - lastListHydratedAt < minIntervalMs) {
    return Promise.resolve()
  }

  const epoch = runtimeStoreEpoch
  const targetSessions = hasDocRefs ? options.rawSessions : lastHydratedRawSessions
  const targetSummary = hasDocRefs ? options.rawSummary : lastHydratedRawSummary
  inFlightRawSessions = targetSessions
  inFlightRawSummary = targetSummary

  const run = (async () => {
    try {
      const res = await callAction('list', {})
      if (epoch !== runtimeStoreEpoch) return
      lastListHydratedAt = Date.now()
      if (hasDocRefs) {
        lastHydratedRawSessions = targetSessions
        lastHydratedRawSummary = targetSummary
      }
      applyRuntimeListResponse(res)
    } catch {
      // Best-effort hydration: keep existing runtime snapshot on transient failure.
    } finally {
      if (epoch === runtimeStoreEpoch) {
        inFlightListPromise = null
        inFlightRawSessions = Symbol('inflight-sessions')
        inFlightRawSummary = Symbol('inflight-summary')
        const nextReq = pendingListRequest
        pendingListRequest = null
        if (nextReq !== null) {
          void hydrateTerminalRuntimeList(nextReq.callAction, {
            force: true,
            ...('rawSessions' in nextReq ? { rawSessions: nextReq.rawSessions } : {}),
            ...('rawSummary' in nextReq ? { rawSummary: nextReq.rawSummary } : {}),
          })
        }
      }
    }
  })()
  inFlightListPromise = run
  return run
}

/** Reset the shared runtime details store (for deterministic test isolation). */
export function resetTerminalRuntimeStore(): void {
  runtimeStoreEpoch += 1
  inFlightListPromise = null
  inFlightRawSessions = Symbol('inflight-sessions')
  inFlightRawSummary = Symbol('inflight-summary')
  pendingListRequest = null
  lastListHydratedAt = 0
  lastHydratedRawSessions = Symbol('unhydrated-sessions')
  lastHydratedRawSummary = Symbol('unhydrated-summary')
  if (runtimeSnapshot.size > 0) {
    runtimeSnapshot = new Map()
    notifyRuntimeListeners()
  }
}

export function useTerminalLiveDocs(): TerminalLiveDocs {
  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const summary = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  return {
    rawSessions,
    rawSummary,
    sessions,
    summaryAttentionCount: summary.attentionCount,
    summaryById: summary.byId,
    presets,
  }
}

/** Terminal list for surfaces that see every node; per-node slots pass their own node slice to `synthesizeTerminalList`. */
export function useTerminalList(
  docs: Pick<TerminalLiveDocs, 'sessions' | 'summaryById'>,
  nodes: HostNodesSlice | undefined,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
): TerminalListItem[] {
  return useMemo(
    () => synthesizeTerminalList(docs.sessions, docs.summaryById, runtimeById, nodes),
    [docs.sessions, docs.summaryById, runtimeById, nodes],
  )
}

/** Server-synced preferences; an explicit `override` (passed down from a parent) wins over the doc. */
export function useTerminalPreferences(override?: TerminalPreferencesDoc): TerminalPreferencesDoc {
  const raw = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  return useMemo(() => override ?? parsePreferencesDoc(raw), [override, raw])
}

/** Node display names (`hostname`, else the localized local label, else the id). */
export function buildNodeDisplayNames(nodes: HostNodesSlice | undefined, localNodeLabel: string): Map<string, string> {
  const names = new Map<string, string>()
  for (const n of nodes ?? []) names.set(n.id, n.hostname || (n.id === 'local' ? localNodeLabel : n.id))
  return names
}
