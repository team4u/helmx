/**
 * Shared browser-side data flow & hooks for `builtin:terminal` (pure TS; Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useContextMenuTrigger, usePersistedState } from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginLocale } from '@helmx/plugin-client'
import { buildTerminalCollection, type TerminalCollection } from './list-model.ts'
import type { HostNodesSlice } from '@helmx/protocol/browser'
import {
  TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, TERMINAL_MOBILE_FONT_SIZE_KEY,
  parsePersistedBoolean, parsePersistedFontSize, parsePersistedKeybarVisibility, parsePersistedTerminalThemeMode,
  resolveDefaultTerminalFontSize, type KeybarVisibilityOverride, type TerminalThemeMode,
  TERMINAL_DEFAULT_FONT_SIZE, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC, formatErrorMessage,
  parsePresetsDoc, parseSessionsDoc, parseSummaryDoc, parseTerminalListRuntimeDetails, synthesizeTerminalList,
  type TerminalAgentSignal, type TerminalOverviewStatusFilter, type TerminalCreateResult, type TerminalListItem, type TerminalPreset,
  type TerminalRuntimeDetail, type TerminalSession, type TerminalSummaryEntry,
} from './types.ts'
import {
  createKeybindingRunner, extractKeybindingSendBoxText, type TerminalKeybinding,
  TERMINAL_PREFERENCES_DOC, parseDesktopShortcutPinned, parsePersistedProcessOverride, parsePreferencesDoc, type TerminalPreferencesDoc,
} from './keybindings.ts'
import { copyTextPreservingFocus } from './clipboard-links.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import type { TerminalViewportController, TerminalViewportUiState } from './TerminalViewport.tsx'

export interface TerminalLiveDocs {
  rawSessions: unknown; rawSummary: unknown; sessions: TerminalSession[]
  summaryAttentionCount: number; summaryById: ReadonlyMap<string, TerminalSummaryEntry>; presets: TerminalPreset[]
}
export type TerminalActionCaller = (actionId: string, input: Record<string, unknown>) => Promise<unknown>

const DEFAULT_VIEWPORT_UI_STATE: TerminalViewportUiState = {
  desktopSendBoxOpen: false, searchOpen: false, fontSize: TERMINAL_DEFAULT_FONT_SIZE,
  defaultFontSize: TERMINAL_DEFAULT_FONT_SIZE, keybarVisibility: 'auto', keybarChecked: false, themeMode: 'follow',
}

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

type RuntimeDocRefs = Pick<TerminalLiveDocs, 'rawSessions' | 'rawSummary'>
type RuntimeHydration = { callAction: TerminalActionCaller; docs?: RuntimeDocRefs }

export function createTerminalRuntimeStore() {
  let snapshot: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
  const listeners = new Set<() => void>()
  let inFlight: { promise: Promise<void>; docs?: RuntimeDocRefs } | undefined
  let queued: RuntimeHydration | undefined
  let hydrated: { at: number; docs?: RuntimeDocRefs } | undefined

  const publish = (next: ReadonlyMap<string, TerminalRuntimeDetail>): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const update = (detail: TerminalRuntimeDetail): void => {
    const current = snapshot.get(detail.id)
    const merged = mergeRuntimeDetail(current, detail)
    if (!isSameRuntimeDetail(current, merged)) publish(new Map(snapshot).set(detail.id, merged))
  }
  const applyList = (response: unknown): void => {
    if (response === null || typeof response !== 'object' || !Array.isArray((response as Record<string, unknown>)['items'])) return
    const next = new Map<string, TerminalRuntimeDetail>()
    for (const detail of parseTerminalListRuntimeDetails(response)) {
      next.set(detail.id, mergeRuntimeDetail(snapshot.get(detail.id), detail))
    }
    if (next.size !== snapshot.size || [...next].some(([id, detail]) => !isSameRuntimeDetail(snapshot.get(id), detail))) publish(next)
  }

  const hydrate = (request: RuntimeHydration, { force = false, minIntervalMs = 0 } = {}): Promise<void> => {
    const previous = inFlight ? inFlight.docs : hydrated?.docs
    const docs = request.docs ?? queued?.docs ?? previous
    const docsChanged = docs?.rawSessions !== previous?.rawSessions || docs?.rawSummary !== previous?.rawSummary
    if (inFlight) {
      if (force || docsChanged) queued = { ...request, docs }
      return inFlight.promise
    }
    if (!force && !docsChanged && hydrated && Date.now() - hydrated.at < minIntervalMs) return Promise.resolve()

    const promise = Promise.resolve().then(async () => {
      try {
        applyList(await request.callAction('list', {}))
        hydrated = { at: Date.now(), docs }
      } catch {
        // A failed refresh leaves the last known runtime details available.
      } finally {
        inFlight = undefined
        const next = queued
        queued = undefined
        if (next) void hydrate(next, { force: true })
      }
    })
    inFlight = { promise, docs }
    return promise
  }

  return {
    update, hydrate,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

type TerminalRuntimeStore = ReturnType<typeof createTerminalRuntimeStore>
const screenRuntimeStores = new WeakMap<object, TerminalRuntimeStore>()

export function getTerminalScreenRuntime(host: object): TerminalRuntimeStore {
  const existing = screenRuntimeStores.get(host)
  if (existing) return existing
  const store = createTerminalRuntimeStore()
  screenRuntimeStores.set(host, store)
  return store
}

export function useTerminalRuntimeDetails(
  store: TerminalRuntimeStore,
  docs: RuntimeDocRefs,
  { enabled, force = false, watchVisibility = false }: { enabled: boolean; force?: boolean; watchVisibility?: boolean },
): ReadonlyMap<string, TerminalRuntimeDetail> {
  const { callAction } = usePluginContext()
  const { rawSessions, rawSummary } = docs
  useEffect(() => {
    if (!enabled) return
    void store.hydrate({ callAction, docs: { rawSessions, rawSummary } }, { force, minIntervalMs: 3_000 })
  }, [store, callAction, rawSessions, rawSummary, enabled, force])
  useEffect(() => {
    if (!watchVisibility || typeof document === 'undefined') return
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        void store.hydrate({ callAction, docs: { rawSessions, rawSummary } }, { minIntervalMs: 5_000 })
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [store, watchVisibility, callAction, rawSessions, rawSummary])
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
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

export function useWorkbenchSelectedTerminal(conversationId: number | undefined) {
  return usePersistedState<string>('workbench-selected-terminal', '', {
    scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined,
    tier: 'session', enabled: conversationId !== undefined,
    parse: (raw) => typeof raw === 'string' ? raw : undefined,
  })
}

export function resolveTerminalWorkbenchSelection(
  terminals: readonly TerminalListItem[], conversationId: number | undefined, nodeId: string, cwd: string,
  selectedId: string, params: Readonly<Record<string, unknown>> | undefined,
) {
  const scopedTerminals = terminals.filter((item) =>
    (conversationId !== undefined && item.conversationId === conversationId) || (cwd !== '' && item.nodeId === nodeId && item.cwd === cwd),
  )
  const scopedIds = new Set(scopedTerminals.map((item) => item.id))
  const otherNodeTerminals = terminals.filter((item) => item.nodeId === nodeId && !scopedIds.has(item.id))
  const explicitId = typeof params?.['terminalId'] === 'string' ? params['terminalId'] :
    typeof params?.['id'] === 'string' ? params['id'] : undefined
  const activeTerminal = (explicitId ? terminals.find((item) => item.id === explicitId) : undefined) ??
    (selectedId ? [...scopedTerminals, ...otherNodeTerminals].find((item) => item.id === selectedId) : undefined) ?? scopedTerminals[0]
  return { scopedTerminals, otherNodeTerminals, activeTerminal, explicitId }
}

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

  return { loading, data, error, run, reset, invalidate }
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

export function useTerminalCollection(props: TerminalCollection, node?: string, project?: string, status?: TerminalOverviewStatusFilter) {
  const locale = usePluginLocale()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  const { items, presets, nodeNames, nodeOnlineMap, groupBy, searchQuery } = props
  const collection = useMemo(() => buildTerminalCollection(props, locale, node, project, status),
    [items, presets, nodeNames, nodeOnlineMap, groupBy, searchQuery, locale, node, project, status])
  return { ...collection, locale, display: (item: TerminalListItem) => collection.display(item, now) }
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

export function useTerminalAppearance() {
  const isMobileLayout = useIsMobileLayout()
  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(TERMINAL_MOBILE_FONT_SIZE_KEY, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const [copyOnSelect, setCopyOnSelect] = usePersistedState<boolean>('copy-on-select', true, { tier: 'local', parse: parsePersistedBoolean })
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>('terminal-keybar-visibility', 'auto', { tier: 'local', parse: parsePersistedKeybarVisibility })
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>('terminal-theme-mode', 'follow', { tier: 'local', parse: parsePersistedTerminalThemeMode })

  const defaultFontSize = resolveDefaultTerminalFontSize(isMobileLayout)
  const fontSize = isMobileLayout ? mobileFontSize : desktopFontSize
  const setFontSize = isMobileLayout ? setMobileFontSize : setDesktopFontSize
  return {
    isMobileLayout, fontSize, setFontSize, defaultFontSize, copyOnSelect, setCopyOnSelect,
    keybarVisibility, setKeybarVisibility, themeMode, setThemeMode,
  }
}

/** One runner per shortcut surface. Tapping an active macro again cancels it. */
export function useKeybindingRunnerState(
  send: (seq: string) => void, disabled: boolean, insert?: (text: string) => void,
  hooks?: { onBeforeSendBox?: () => void; onAfterRun?: () => void },
) {
  const [runningId, setRunningId] = useState<string | null>(null)
  const latest = useRef({ send, insert, hooks })
  latest.current = { send, insert, hooks }
  const [runner] = useState(() => createKeybindingRunner((seq) => latest.current.send(seq), { onStateChange: setRunningId }))
  useEffect(() => runner.cancel, [runner])
  useEffect(() => { if (disabled) runner.cancel() }, [runner, disabled])
  const runBinding = useCallback((binding: TerminalKeybinding, afterRun?: () => void) => {
    if (disabled) return
    const { insert, hooks } = latest.current
    if (binding.target === 'sendbox' && insert) {
      hooks?.onBeforeSendBox?.()
      return insert(extractKeybindingSendBoxText(binding))
    }
    if (runner.activeId() === binding.id) return runner.cancel()
    void runner.run(binding)
    hooks?.onAfterRun?.()
    afterRun?.()
  }, [disabled, runner])
  return { runningId, runBinding, cancel: runner.cancel }
}

export interface TerminalItemActions {
  onOpenSplitTerminal?: (id: string) => void
  onRequestRestart?: (item: TerminalListItem) => void
  onRequestNewFromTerminal?: (item: TerminalListItem) => void
  onRequestRename: (item: TerminalListItem) => void
  onRequestClose: (item: TerminalListItem) => void
}

/** Shared button-dropdown + right-click context-menu state for sidebar rows and overview cards. */
export function useTerminalItemMenus(
  actions: TerminalItemActions, testIdPrefix: string, returnFocusSelector: string,
  items: readonly TerminalListItem[],
) {
  const [openBtnMenuId, setOpenBtnMenuId] = useState<string | null>(null)
  const closeBtnMenu = useCallback(() => setOpenBtnMenuId(null), [])
  const contextMenu = useContextMenuTrigger<string>({ returnFocusSelector, onOpen: closeBtnMenu })
  const closeContextMenu = contextMenu.close

  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items])
  const contextTargetItem = contextMenu.target === null ? null : byId.get(contextMenu.target) ?? null
  useEffect(() => { if (contextMenu.open && contextTargetItem === null) closeContextMenu() }, [contextMenu.open, contextTargetItem, closeContextMenu])
  useEffect(() => {
    if (openBtnMenuId !== null && !byId.has(openBtnMenuId)) setOpenBtnMenuId(null)
  }, [openBtnMenuId, byId])

  function setButtonOpen(id: string, open: boolean) {
    if (open) closeContextMenu()
    setOpenBtnMenuId(open ? id : null)
  }
  return { actions, testIdPrefix, openBtnMenuId, setButtonOpen, closeBtnMenu, contextMenu, contextTargetItem }
}

/** Shared persisted viewport shortcut preferences (`desktop-shortcuts-pinned` + per-terminal `processOverride`). */
export function useTerminalViewportControls(
  activeTerminalId: string | undefined,
  preferences: TerminalPreferencesDoc,
  openDrawer: (id: 'shortcuts' | 'shortcuts-create' | 'toolbar') => void,
  onRuntimeUpdate: (detail: TerminalRuntimeDetail) => void,
) {
  const controllerRef = useRef<TerminalViewportController | null>(null)
  const [viewportState, setViewportState] = useState(DEFAULT_VIEWPORT_UI_STATE)
  const [shortcutsPopoverOpen, setShortcutsPopoverOpen] = useState(false)
  const [shortcutsPinned, setShortcutsPinned] = usePersistedState<boolean>('desktop-shortcuts-pinned', false, {
    tier: 'local', parse: parseDesktopShortcutPinned,
  })
  const [processOverride, setProcessOverride] = usePersistedState<string | null>('terminal-shortcut-process', null, {
    tier: 'local', scopeKey: activeTerminalId ? `term:${activeTerminalId}` : undefined,
    enabled: activeTerminalId !== undefined, parse: parsePersistedProcessOverride,
  })
  const onOpenCreate = () => openDrawer('shortcuts-create')
  const onOpenManager = () => openDrawer('shortcuts')
  const shared = { controllerRef, preferences, shortcutsPinned, processOverride, onProcessOverrideChange: setProcessOverride }
  return {
    controllerRef, viewportState, shortcutsPopoverOpen,
    toggleShortcuts: () => setShortcutsPopoverOpen((open) => !open),
    popoverProps: {
      processOverride, onProcessOverrideChange: setProcessOverride, preferencesOverride: preferences,
      open: shortcutsPopoverOpen, onOpenChange: setShortcutsPopoverOpen,
      pinned: shortcutsPinned, onPinnedChange: setShortcutsPinned, onOpenCreate, onOpenManager,
    },
    viewportProps: {
      ...shared, onUnpinShortcuts: () => setShortcutsPinned(false), onOpenShortcutsPopover: () => setShortcutsPopoverOpen(true),
      onOpenShortcutsCreate: onOpenCreate, onOpenShortcutsManager: onOpenManager, onOpenToolbarManager: () => openDrawer('toolbar'),
      onViewportStateChange: setViewportState, onRuntimeUpdate,
    },
  }
}

export type TerminalViewportControls = ReturnType<typeof useTerminalViewportControls>
export type TerminalActions = ReturnType<typeof useTerminalActions>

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
  const [renameError, setRenameError] = useState<string | null>(null)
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

  const startRename = useCallback((item: TerminalListItem): void => { setRenamingItem(item); setRenameDraft(item.title); setRenameError(null) }, [])

  const confirmRename = useCallback(async (): Promise<void> => {
    const nextTitle = renameDraft.trim()
    if (!renamingItem || nextTitle === '') return
    setRenaming(true)
    setRenameError(null)
    try { await ctx.callAction('rename', { id: renamingItem.id, title: nextTitle }); setRenamingItem(null) }
    catch (err) { setRenameError(formatErrorMessage(err)) }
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
    renaming, renameError, confirmPruneOpen, setConfirmPruneOpen, pruningExited, restart, duplicate, executeClose, requestClose,
    startRename, confirmRename, confirmPruneExited,
  }
}
