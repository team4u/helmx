/**
 * Shared browser-side data flow & hooks for `builtin:terminal` (pure TS; Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useContextMenuTrigger, usePersistedState } from '@helmx/ui'
import { usePluginContext, usePluginDoc } from '@helmx/plugin-client'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  TERMINAL_DEFAULT_FONT_SIZE, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC, formatErrorMessage,
  parsePresetsDoc, parseSessionsDoc, parseSummaryDoc, parseTerminalListRuntimeDetails, synthesizeTerminalList,
  type TerminalAgentSignal, type TerminalCreateResult, type TerminalListItem, type TerminalPreset,
  type TerminalRuntimeDetail, type TerminalSession, type TerminalSummaryEntry,
} from './types.ts'
import { TERMINAL_PREFERENCES_DOC, parseDesktopShortcutPinned, parsePersistedProcessOverride, parsePreferencesDoc, type TerminalPreferencesDoc } from './keybindings.ts'
import { copyTextPreservingFocus } from './clipboard-links.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import type { TerminalViewportUiState } from './TerminalViewport.tsx'

export interface TerminalLiveDocs {
  rawSessions: unknown; rawSummary: unknown; sessions: TerminalSession[]
  summaryAttentionCount: number; summaryById: ReadonlyMap<string, TerminalSummaryEntry>; presets: TerminalPreset[]
}
export type TerminalActionCaller = (actionId: string, input: Record<string, unknown>) => Promise<unknown>

export const DEFAULT_VIEWPORT_UI_STATE: TerminalViewportUiState = {
  desktopSendBoxOpen: false, searchOpen: false, fontSize: TERMINAL_DEFAULT_FONT_SIZE,
  defaultFontSize: TERMINAL_DEFAULT_FONT_SIZE, keybarVisibility: 'auto', keybarChecked: false, themeMode: 'follow',
}

// Shared browser-side runtime details store (across KeepAlive tabs & workbench)

let runtimeSnapshot: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
const runtimeListeners = new Set<() => void>()
let inFlightListPromise: Promise<void> | null = null
let inFlightRawSessions: unknown = Symbol('inflight-sessions')
let inFlightRawSummary: unknown = Symbol('inflight-summary')
let pendingListRequest: { callAction: TerminalActionCaller; rawSessions?: unknown; rawSummary?: unknown } | null = null
let lastListHydratedAt = 0
let lastHydratedRawSessions: unknown = Symbol('unhydrated-sessions')
let lastHydratedRawSummary: unknown = Symbol('unhydrated-summary')
let runtimeStoreEpoch = 0

const notifyRuntimeListeners = (): void => { for (const l of runtimeListeners) l() }
const RUNTIME_SCALAR_KEYS = [
  'id', 'processState', 'unreadAttention', 'attachedClients', 'foregroundCommand', 'activeProcess',
  'paneTitle', 'cols', 'rows', 'exitCode', 'lastActivityAt', 'errorMessage', 'nodeOnline',
] as const

const isSameAgentSignal = (a: TerminalAgentSignal | undefined, b: TerminalAgentSignal | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && a.kind === b.kind && a.source === b.source && a.confidence === b.confidence && a.summary === b.summary && a.updatedAt === b.updatedAt)

const isSameRuntimeDetail = (a: TerminalRuntimeDetail | undefined, b: TerminalRuntimeDetail | undefined): boolean =>
  a === b || (a !== undefined && b !== undefined && isSameAgentSignal(a.agentSignal, b.agentSignal) && RUNTIME_SCALAR_KEYS.every((k) => a[k] === b[k]))

function mergeRuntimeDetail(existing: TerminalRuntimeDetail | undefined, incoming: TerminalRuntimeDetail): TerminalRuntimeDetail {
  const merged: TerminalRuntimeDetail = { ...incoming }
  if (merged.nodeOnline === undefined && existing?.nodeOnline !== undefined) merged.nodeOnline = existing.nodeOnline
  if (existing?.lastActivityAt !== undefined && (merged.lastActivityAt === undefined || existing.lastActivityAt > merged.lastActivityAt)) {
    merged.lastActivityAt = existing.lastActivityAt
  }
  return merged
}

const subscribeRuntimeDetails = (listener: () => void): (() => void) => { runtimeListeners.add(listener); return () => runtimeListeners.delete(listener) }
const getRuntimeDetailsSnapshot = (): ReadonlyMap<string, TerminalRuntimeDetail> => runtimeSnapshot

export const useTerminalRuntimeDetails = (): ReadonlyMap<string, TerminalRuntimeDetail> =>
  useSyncExternalStore(subscribeRuntimeDetails, getRuntimeDetailsSnapshot, getRuntimeDetailsSnapshot)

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
  if (res === null || typeof res !== 'object' || !Array.isArray((res as Record<string, unknown>)['items'])) return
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

export function hydrateTerminalRuntimeList(
  callAction: TerminalActionCaller,
  options?: { force?: boolean; minIntervalMs?: number; rawSessions?: unknown; rawSummary?: unknown },
): Promise<void> {
  const hasDocRefs = options !== undefined && ('rawSessions' in options || 'rawSummary' in options)
  const docsChanged =
    hasDocRefs &&
    (options.rawSessions !== (inFlightListPromise ? inFlightRawSessions : lastHydratedRawSessions) ||
      options.rawSummary !== (inFlightListPromise ? inFlightRawSummary : lastHydratedRawSummary))
  const force = options?.force === true || docsChanged
  const minIntervalMs = options?.minIntervalMs ?? 0

  if (inFlightListPromise !== null) {
    if (force) pendingListRequest = { callAction, ...(hasDocRefs ? { rawSessions: options.rawSessions, rawSummary: options.rawSummary } : {}) }
    return inFlightListPromise
  }
  if (!force && minIntervalMs > 0 && lastListHydratedAt > 0 && Date.now() - lastListHydratedAt < minIntervalMs) return Promise.resolve()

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
      if (hasDocRefs) { lastHydratedRawSessions = targetSessions; lastHydratedRawSummary = targetSummary }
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

export function resetTerminalRuntimeStore(): void {
  runtimeStoreEpoch += 1
  inFlightListPromise = null
  inFlightRawSessions = Symbol('inflight-sessions')
  inFlightRawSummary = Symbol('inflight-summary')
  pendingListRequest = null
  lastListHydratedAt = 0
  lastHydratedRawSessions = Symbol('unhydrated-sessions')
  lastHydratedRawSummary = Symbol('unhydrated-summary')
  if (runtimeSnapshot.size > 0) { runtimeSnapshot = new Map(); notifyRuntimeListeners() }
}

export function useTerminalLiveDocs(): TerminalLiveDocs {
  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const summary = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  return { rawSessions, rawSummary, sessions, summaryAttentionCount: summary.attentionCount, summaryById: summary.byId, presets }
}

export const useTerminalList = (
  docs: Pick<TerminalLiveDocs, 'sessions' | 'summaryById'>,
  nodes: HostNodesSlice | undefined,
  runtimeById: ReadonlyMap<string, TerminalRuntimeDetail>,
): TerminalListItem[] => useMemo(() => synthesizeTerminalList(docs.sessions, docs.summaryById, runtimeById, nodes), [docs.sessions, docs.summaryById, runtimeById, nodes])

export function useTerminalPreferences(override?: TerminalPreferencesDoc): TerminalPreferencesDoc {
  const raw = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  return useMemo(() => override ?? parsePreferencesDoc(raw), [override, raw])
}

export function buildNodeDisplayNames(nodes: HostNodesSlice | undefined, localNodeLabel: string): Map<string, string> {
  return new Map((nodes ?? []).map((n) => [n.id, n.id === 'local' ? localNodeLabel : n.id]))
}

// Shared client hooks

/** Sequence-guarded async request hook that discards stale out-of-order responses. */
export function useAsyncRequest<T>() {
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seqRef = useRef(0)

  const invalidate = useCallback(() => { seqRef.current += 1; setLoading(false) }, [])
  const reset = useCallback((nextData: T | null = null) => { seqRef.current += 1; setLoading(false); setData(nextData); setError(null) }, [])
  const run = useCallback(async (
    fn: () => Promise<T>,
    opts?: { clearData?: boolean; onSuccess?: (val: T) => void; onError?: (err: unknown) => T | null | undefined },
  ): Promise<T | undefined> => {
    const seq = ++seqRef.current
    setLoading(true); setError(null)
    if (opts?.clearData) setData(null)
    try {
      const res = await fn()
      if (seq !== seqRef.current) return undefined
      setData(res); opts?.onSuccess?.(res)
      return res
    } catch (err) {
      if (seq !== seqRef.current) return undefined
      const fallback = opts?.onError?.(err)
      if (fallback !== undefined) setData(fallback)
      else { setData(null); setError(formatErrorMessage(err)) }
      return undefined
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [])

  return { loading, data, error, run, reset, invalidate, setData, setError }
}

/** Focus-preserving clipboard copy with auto-clearing copied state. */
export function useCopyFeedback<K extends string = string>(durationMs = 1800) {
  const [copiedKey, setCopiedKey] = useState<K | null>(null)
  const [failedKey, setFailedKey] = useState<K | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) { clearTimeout(timerRef.current); timerRef.current = null }
    setCopiedKey(null); setFailedKey(null)
  }, [])
  useEffect(() => clear, [clear])

  const copy = useCallback(async (key: K, text: string): Promise<boolean> => {
    if (!text) return false
    const ok = await copyTextPreservingFocus(text)
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    setCopiedKey(ok ? key : null); setFailedKey(ok ? null : key)
    timerRef.current = setTimeout(() => { timerRef.current = null; setCopiedKey(null); setFailedKey(null) }, durationMs)
    return ok
  }, [durationMs])

  return { copiedKey, failedKey, copy, clear }
}

export function useNowTick(intervalMs = 30_000): number {
  const [now, setNow] = useState<number>(() => Date.now())
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(id) }, [intervalMs])
  return now
}

export function useIsMobileLayout(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => isMobileViewport())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => setIsMobile(isMobileViewport())
    update()
    window.addEventListener('resize', update)
    const mqs: MediaQueryList[] = []
    if (typeof window.matchMedia === 'function') {
      for (const q of ['(max-width: 860px)', '(pointer: coarse)']) {
        try {
          const mq = window.matchMedia(q)
          if (typeof mq.addEventListener === 'function') { mq.addEventListener('change', update); mqs.push(mq) }
        } catch { /* ignore */ }
      }
    }
    return () => { window.removeEventListener('resize', update); for (const mq of mqs) mq.removeEventListener('change', update) }
  }, [])
  return isMobile
}

/** Shared button-dropdown + right-click context-menu state for sidebar rows and overview cards. */
export function useTerminalItemMenus(items: readonly TerminalListItem[], visibleIds: ReadonlySet<string> | null, returnFocusSelector: string) {
  const [openBtnMenuId, setOpenBtnMenuId] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuId(null), [])
  const contextMenu = useContextMenuTrigger<string>({ returnFocusSelector, onOpen: closeBtnMenu })
  const closeContextMenu = contextMenu.close

  const contextTargetItem = useMemo(() => {
    if (contextMenu.target === null) return null
    if (visibleIds !== null && !visibleIds.has(contextMenu.target)) return null
    return items.find((i) => i.id === contextMenu.target) ?? null
  }, [items, visibleIds, contextMenu.target])

  useEffect(() => { if (contextMenu.open && contextTargetItem === null) closeContextMenu() }, [contextMenu.open, contextTargetItem, closeContextMenu])
  useEffect(() => {
    if (openBtnMenuId === null) return
    const stillVisible = visibleIds !== null ? visibleIds.has(openBtnMenuId) : items.some((i) => i.id === openBtnMenuId)
    if (!stillVisible) setOpenBtnMenuId(null)
  }, [openBtnMenuId, visibleIds, items])

  return { openBtnMenuId, setOpenBtnMenuId, closeBtnMenu, contextMenu, closeContextMenu, contextTargetItem }
}

/** Shared persisted viewport shortcut preferences (`desktop-shortcuts-pinned` + per-terminal `processOverride`). */
export function useTerminalViewportPrefs(activeTerminalId: string | undefined) {
  const [shortcutsPinned, setShortcutsPinned] = usePersistedState<boolean>('desktop-shortcuts-pinned', false, {
    tier: 'local', parse: parseDesktopShortcutPinned,
  })
  const [processOverride, setProcessOverride] = usePersistedState<string | null>('terminal-shortcut-process', null, {
    tier: 'local', scopeKey: activeTerminalId ? `term:${activeTerminalId}` : undefined,
    enabled: activeTerminalId !== undefined, parse: parsePersistedProcessOverride,
  })
  return { shortcutsPinned, setShortcutsPinned, processOverride, setProcessOverride }
}

export interface UseTerminalActionsOptions {
  requestIdPrefix: string
  onDuplicated?: (createdId: string) => void
  onClosed?: (target: TerminalListItem) => void
}

/** Shared CRUD actions & modal state for terminal close, rename, restart, duplicate, and prune. */
export function useTerminalActions({ requestIdPrefix, onDuplicated, onClosed }: UseTerminalActionsOptions) {
  const ctx = usePluginContext()
  const [pendingCloseItem, setPendingCloseItem] = useState<TerminalListItem | null>(null)
  const [closing, setClosing] = useState(false)
  const [renamingItem, setRenamingItem] = useState<TerminalListItem | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [confirmPruneOpen, setConfirmPruneOpen] = useState(false)
  const [pruningExited, setPruningExited] = useState(false)

  const restart = useCallback(async (item: TerminalListItem): Promise<void> => {
    try { await ctx.callAction('restart', { id: item.id, expectedGeneration: item.generation }) }
    catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
  }, [ctx])

  const duplicate = useCallback(async (item: TerminalListItem): Promise<void> => {
    try {
      const res = (await ctx.callAction('duplicate', {
        id: item.id, requestId: `${requestIdPrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })) as TerminalCreateResult
      if (res.item.id) onDuplicated?.(res.item.id)
    } catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
  }, [ctx, requestIdPrefix, onDuplicated])

  const executeClose = useCallback(async (target: TerminalListItem): Promise<void> => {
    setClosing(true)
    try { await ctx.callAction('close', { id: target.id }); setPendingCloseItem(null); onClosed?.(target) }
    catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
    finally { setClosing(false) }
  }, [ctx, onClosed])

  const requestClose = useCallback((item: TerminalListItem): void => {
    if (item.processState === 'exited' && item.exitCode === 0) void executeClose(item)
    else setPendingCloseItem(item)
  }, [executeClose])

  const startRename = useCallback((item: TerminalListItem): void => { setRenamingItem(item); setRenameDraft(item.title) }, [])

  const confirmRename = useCallback(async (): Promise<void> => {
    const nextTitle = renameDraft.trim()
    if (!renamingItem || nextTitle === '') return
    setRenaming(true)
    try { await ctx.callAction('rename', { id: renamingItem.id, title: nextTitle }); setRenamingItem(null) }
    catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
    finally { setRenaming(false) }
  }, [ctx, renamingItem, renameDraft])

  const confirmPruneExited = useCallback(async (nodeFilter = 'all'): Promise<void> => {
    setPruningExited(true)
    try { await ctx.callAction('prune_exited', nodeFilter !== 'all' ? { nodeId: nodeFilter } : {}); setConfirmPruneOpen(false) }
    catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
    finally { setPruningExited(false) }
  }, [ctx])

  return {
    pendingCloseItem, setPendingCloseItem, closing, renamingItem, setRenamingItem, renameDraft, setRenameDraft,
    renaming, confirmPruneOpen, setConfirmPruneOpen, pruningExited, restart, duplicate, executeClose, requestClose,
    startRename, confirmRename, confirmPruneExited,
  }
}
