/**
 * Shared browser-side data flow & hooks for `builtin:terminal` (pure TS; Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react'
import { useContextMenuTrigger, usePersistedState } from '@helmx/ui'
import { useHostNodes, usePluginAction, usePluginClientHost, usePluginContext, usePluginDoc, usePluginLocale, usePluginQuery } from '@helmx/plugin-client'
import { buildTerminalCollection, type TerminalCollection } from './list-model.ts'
import type { HostNodesSlice, NodeDetailSlotProps } from '@helmx/protocol/browser'
import {
  TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, TERMINAL_MOBILE_FONT_SIZE_KEY,
  parsePersistedBoolean, parsePersistedFontSize, parsePersistedKeybarVisibility, parsePersistedTerminalThemeMode,
  resolveDefaultTerminalFontSize, type KeybarVisibilityOverride, type TerminalThemeMode,
  TERMINAL_DEFAULT_FONT_SIZE, TERMINAL_PRESETS_DOC, TERMINAL_SESSIONS_DOC, TERMINAL_SUMMARY_DOC, formatErrorMessage,
  parsePresetsDoc, parseSessionsDoc, parseSummaryDoc, parseTerminalListRuntimeDetails, synthesizeTerminalList,
  type TerminalOverviewStatusFilter, type TerminalCreateResult, type TerminalListItem, type TerminalPresetModelsResult, type TerminalProbeNodeResult, parseProbeNodeResult,
  type TerminalRuntimeDetail, type CreateTerminalInput, parsePersistedRecentCwds, recordRecentCwd,
} from './types.ts'
import {
  createKeybindingRunner, extractKeybindingSendBoxText, type TerminalKeybinding,
  TERMINAL_PREFERENCES_DOC, parseDesktopShortcutPinned, parsePersistedProcessOverride, parsePreferencesDoc, type TerminalPreferencesDoc,
} from './keybindings.ts'
import { copyTextPreservingFocus } from './clipboard-links.ts'
import { isMobileViewport, preventFocusEvent, startMobileKeyRepeat } from './mobile-helpers.ts'
import type { TerminalViewportController, TerminalViewportUiState } from './TerminalViewport.tsx'

interface RuntimeDocRefs { rawSessions: unknown; rawSummary: unknown }
export type TerminalActionCaller = (actionId: string, input: Record<string, unknown>) => Promise<unknown>

const DEFAULT_VIEWPORT_UI_STATE: TerminalViewportUiState = {
  desktopSendBoxOpen: false, searchOpen: false, fontSize: TERMINAL_DEFAULT_FONT_SIZE,
  defaultFontSize: TERMINAL_DEFAULT_FONT_SIZE, keybarVisibility: 'auto', keybarChecked: false, themeMode: 'follow',
}

function same<T extends object>(a: T, b: T) {
  const keys = Object.keys(a) as (keyof T)[]
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key])
}

// Runtime frames are flat parsed DTOs apart from the signal. Preserve references on no-op frames.
function mergeRuntimeDetail(current: TerminalRuntimeDetail | undefined, incoming: TerminalRuntimeDetail) {
  if (!current) return incoming
  const merged = { ...incoming }
  if (merged.nodeOnline === undefined && current.nodeOnline !== undefined) merged.nodeOnline = current.nodeOnline
  if (current.lastActivityAt !== undefined && (merged.lastActivityAt === undefined || current.lastActivityAt > merged.lastActivityAt)) {
    merged.lastActivityAt = current.lastActivityAt
  }
  if (merged.agentSignal && current.agentSignal && same(merged.agentSignal, current.agentSignal)) merged.agentSignal = current.agentSignal
  return same(merged, current) ? current : merged
}

type RuntimeHydration = { callAction: TerminalActionCaller; docs?: RuntimeDocRefs }

function createTerminalRuntimeStore() {
  let snapshot: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
  const listeners = new Set<() => void>()
  let pending: Promise<void> | undefined
  let latest: RuntimeHydration | undefined
  let hydratedAt = -Infinity

  const publish = (next: ReadonlyMap<string, TerminalRuntimeDetail>): void => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const update = (detail: TerminalRuntimeDetail): void => {
    const current = snapshot.get(detail.id)
    const merged = mergeRuntimeDetail(current, detail)
    if (current !== merged) publish(new Map(snapshot).set(detail.id, merged))
  }
  const applyList = (response: unknown, started: typeof snapshot): void => {
    if (response === null || typeof response !== 'object' || !Array.isArray((response as Record<string, unknown>)['items'])) return
    const next = new Map<string, TerminalRuntimeDetail>()
    for (const detail of parseTerminalListRuntimeDetails(response)) {
      const current = snapshot.get(detail.id)
      // A channel update received during the read is newer than its snapshot.
      const outdated = current && current !== started.get(detail.id)
      const incoming = outdated ? { ...current, nodeOnline: detail.nodeOnline } : detail
      next.set(detail.id, mergeRuntimeDetail(current, incoming))
    }
    for (const [id, detail] of snapshot) {
      if (!next.has(id) && started.get(id) !== detail) next.set(id, detail)
    }
    if (next.size !== snapshot.size || [...next].some(([id, detail]) => snapshot.get(id) !== detail)) publish(next)
  }

  function hydrate(request: RuntimeHydration, { force = false, minIntervalMs = 0 } = {}): Promise<void> {
    const docs = request.docs ?? latest?.docs
    const changed = docs?.rawSessions !== latest?.docs?.rawSessions || docs?.rawSummary !== latest?.docs?.rawSummary
    if (!force && !changed && (pending || Date.now() - hydratedAt < minIntervalMs)) return pending ?? Promise.resolve()
    latest = { ...request, docs }
    if (pending) return pending

    // Only the latest revision can commit. Any number of invalidations schedules one trailing read.
    const run = Promise.resolve().then(async () => {
      while (pending === run && latest) {
        const current = latest
        const started = snapshot
        try {
          const list = await current.callAction('list', {})
          if (latest !== current) continue
          applyList(list, started)
          hydratedAt = Date.now()
        } catch {
          // Retain last known details but allow immediate retry on failure.
          if (latest === current) hydratedAt = -Infinity
        }
        if (latest === current) break
      }
      if (pending === run) pending = undefined
    })
    pending = run
    return run
  }

  return {
    update, hydrate,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          pending = latest = undefined
          hydratedAt = -Infinity
          snapshot = new Map()
        }
      }
    },
  }
}

const stores = new WeakMap<object, ReturnType<typeof createTerminalRuntimeStore>>()
export function getTerminalScreenRuntime(host: object) {
  const store = stores.get(host) ?? createTerminalRuntimeStore()
  stores.set(host, store)
  return store
}

const noRuntime: ReadonlyMap<string, TerminalRuntimeDetail> = new Map()
const noSubscription = () => () => {}
const emptySnapshot = () => noRuntime

/** All surfaces project the public documents. Only active screens and workbenches read runtime data. */
export function useTerminalList({ list, details, node, scope }: {
  list?: boolean; details?: boolean; node?: NodeDetailSlotProps; scope?: number
} = {}) {
  const { callAction, conversationId } = usePluginContext()
  const scoped = scope !== undefined && scope !== conversationId
  const host = usePluginClientHost()
  const nodes = useHostNodes()
  const rawSessions = usePluginDoc(TERMINAL_SESSIONS_DOC)
  const rawSummary = usePluginDoc(TERMINAL_SUMMARY_DOC)
  const rawPresets = usePluginDoc(TERMINAL_PRESETS_DOC)
  const sessions = useMemo(() => parseSessionsDoc(rawSessions), [rawSessions])
  const summary = useMemo(() => parseSummaryDoc(rawSummary), [rawSummary])
  const presets = useMemo(() => parsePresetsDoc(rawPresets), [rawPresets])
  // A scoped action may expose fewer terminals than the global screen.
  const runtime = useMemo(() => scoped
    ? createTerminalRuntimeStore() : getTerminalScreenRuntime(conversationId === undefined ? host : callAction),
  [host, scope, scoped, conversationId, callAction])
  const live = list !== undefined
  const snapshot = useSyncExternalStore(live ? runtime.subscribe : noSubscription, live ? runtime.getSnapshot : emptySnapshot, emptySnapshot)
  const watch = list && sessions.some(s => s.desiredState !== 'closing')
  useEffect(() => {
    if (!watch && !details) return
    const request: RuntimeHydration = {
      callAction: scoped ? (action, input) => callAction(action, input, { conversationId: scope }) : callAction,
      docs: { rawSessions, rawSummary },
    }
    const refresh = (force: boolean, minIntervalMs: number) => {
      if (document.visibilityState !== 'hidden') void runtime.hydrate(request, { force, minIntervalMs })
    }
    refresh(!!details, 3_000)
    const resume = () => refresh(false, 5_000)
    document.addEventListener('visibilitychange', resume)
    return () => document.removeEventListener('visibilitychange', resume)
  }, [runtime, callAction, scope, scoped, rawSessions, rawSummary, watch, details])
  const terminals = useMemo(() => node ? synthesizeTerminalList(
    sessions.filter(s => s.nodeId === node.nodeId), summary.byId, snapshot,
    [{ id: node.nodeId, kind: node.isLocal ? 'local' : 'byom', online: node.isOnline }],
  ) : synthesizeTerminalList(sessions, summary.byId, snapshot, nodes), [sessions, summary, snapshot, nodes, node])
  return { terminals, nodes, sessions, presets, rawSummary, rawSessions, summaryAttentionCount: summary.attentionCount, update: runtime.update }
}

export function useWorkbenchSelection(
  terminals: readonly TerminalListItem[], conversationId: number | undefined, nodeId: string, cwd: string,
  params: Readonly<Record<string, unknown>> | undefined,
) {
  const [selectedId, setSelectedId] = usePersistedState<string>('workbench-selected-terminal', '', {
    scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined,
    tier: 'session', enabled: conversationId !== undefined,
    parse: (raw) => typeof raw === 'string' ? raw : undefined,
  })
  const { scopedTerminals, otherNodeTerminals } = useMemo(() => {
    const scopedTerminals: TerminalListItem[] = [], otherNodeTerminals: TerminalListItem[] = []
    for (const item of terminals) {
      const sameNode = item.nodeId === nodeId
      if ((conversationId !== undefined && item.conversationId === conversationId) || (sameNode && cwd && item.cwd === cwd)) scopedTerminals.push(item)
      else if (sameNode) otherNodeTerminals.push(item)
    }
    return { scopedTerminals, otherNodeTerminals }
  }, [terminals, conversationId, nodeId, cwd])
  const explicitId = typeof params?.['terminalId'] === 'string' ? params['terminalId'] :
    typeof params?.['id'] === 'string' ? params['id'] : undefined
  const activeTerminal = (explicitId ? terminals.find((item) => item.id === explicitId) : undefined) ??
    (selectedId ? [...scopedTerminals, ...otherNodeTerminals].find((item) => item.id === selectedId) : undefined) ?? scopedTerminals[0]
  return { scopedTerminals, otherNodeTerminals, activeTerminal, setSelectedId }
}

export function useTerminalPreferences(override?: TerminalPreferencesDoc): TerminalPreferencesDoc {
  const raw = usePluginDoc(TERMINAL_PREFERENCES_DOC)
  return useMemo(() => override ?? parsePreferencesDoc(raw), [override, raw])
}

export function buildNodeDisplayNames(nodes: HostNodesSlice | undefined, localNodeLabel: string): Map<string, string> {
  return new Map((nodes ?? []).map((n) => [n.id, n.id === 'local' ? localNodeLabel : n.id]))
}

// Shared client hooks

// Identical inputs can belong to a different host or conversation after a context change.
export function useWorkspaceQuery<T>(action: 'recent_workspaces' | 'list_workspace_files', input: object, options?: { enabled: boolean; delay: number }) {
  const { callAction } = usePluginContext()
  const [identity, setIdentity] = useState({ callAction, revision: 0 })
  if (identity.callAction !== callAction) setIdentity({ callAction, revision: identity.revision + 1 })
  const { ready, data, error } = usePluginQuery<T>(action, input, { ...options, revision: identity.revision })
  return { ready, data: ready ? data : undefined, error }
}

// A manual refresh adds refresh:true without changing the identity of the resource.
function useRefreshable<T>(read: ((refresh: boolean) => Promise<T>) | undefined, retain = false) {
  const [attempt, setAttempt] = useState<{ read: typeof read }>()
  const refresh = attempt?.read === read ? attempt : undefined
  const [result, setResult] = useState<{ read: typeof read; refresh: typeof refresh; data: T | null; error: string | null }>()
  useEffect(() => {
    if (!read) return
    let active = true
    void read(!!refresh).then(
      data => { if (active) setResult({ read, refresh, data, error: null }) },
      err => { if (active) setResult({ read, refresh, data: null, error: formatErrorMessage(err) }) },
    )
    return () => { active = false }
  }, [read, refresh])
  const current = read && result?.read === read ? result : undefined
  const loading = !!read && (!current || current.refresh !== refresh)
  return {
    data: !loading || retain ? current?.data ?? null : null, error: loading ? null : current?.error ?? null,
    loading, refresh: () => setAttempt({ read }),
  }
}

// Cache only successful supported probes. A forced probe supersedes older in-flight reads.
interface ProbeRead { pending: Promise<TerminalProbeNodeResult>; expiresAt: number }
const probes = new WeakMap<TerminalActionCaller, Map<string, ProbeRead>>()
export function useNodeProbe(nodeId: string, cache = false) {
  const { callAction } = usePluginContext()
  return useRefreshable(useMemo(() => !nodeId ? undefined : (refresh: boolean) => {
    const entries = probes.get(callAction) ?? new Map<string, ProbeRead>()
    probes.set(callAction, entries)
    const previous = entries.get(nodeId)
    if (!refresh && previous && (previous.expiresAt === Infinity || (cache && previous.expiresAt > Date.now()))) return previous.pending
    const pending = callAction('probe_node', refresh ? { nodeId, refresh } : { nodeId }).then(raw => parseProbeNodeResult(nodeId, raw))
    const entry = { pending, expiresAt: Infinity }
    entries.set(nodeId, entry)
    const discard = () => { if (entries.get(nodeId) === entry) entries.delete(nodeId) }
    void pending.then(({ capabilities }) => {
      if (cache && capabilities.supported && capabilities.available) entry.expiresAt = Date.now() + 30_000
      else discard()
    }, discard)
    return pending
  }, [callAction, nodeId, cache]))
}

export function usePresetModels(nodeId: string, presetId: string) {
  const { callAction } = usePluginContext()
  return useRefreshable(useMemo(() => !nodeId || !presetId ? undefined : (refresh: boolean) =>
    callAction('preset_models', refresh ? { nodeId, presetId, refresh } : { nodeId, presetId }) as Promise<TerminalPresetModelsResult>,
  [callAction, nodeId, presetId]), true)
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

/** One held key per surface. Backspace fires on press, toolbar keys on click or repeat. */
export function useHeldKey(disabled: boolean, interval: number, slop: number, setPressed?: (held: boolean) => void) {
  const held = useRef<{ pointerId: number; x: number; y: number; cancel: () => void } | null>(null)
  const stop = useCallback(() => {
    held.current?.cancel()
    held.current = null
    setPressed?.(false)
  }, [setPressed])
  useEffect(() => stop, [stop, disabled])
  return {
    start(e: PointerEvent<HTMLButtonElement>, repeat: () => void, press: () => void) {
      e.preventDefault()
      if (disabled) return
      stop()
      setPressed?.(true)
      press()
      held.current = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, cancel: startMobileKeyRepeat(repeat, interval) }
    },
    handlers: {
      onPointerMove(e: PointerEvent<HTMLButtonElement>) {
        const start = held.current
        if (start && e.pointerId === start.pointerId && (Math.abs(e.clientX - start.x) > slop || Math.abs(e.clientY - start.y) > slop)) stop()
      },
      onPointerUp: stop, onPointerCancel: stop, onPointerLeave: stop, onMouseDown: preventFocusEvent, onTouchStart: preventFocusEvent,
    },
  }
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

function requestId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function useTerminalCreate(prefix: 'web' | 'wb', onError?: (message: string) => void) {
  const [recentCwds, setRecent] = usePersistedState<Record<string, string[]>>('recent-cwds', {}, {
    tier: 'local', parse: parsePersistedRecentCwds,
  })
  const action = usePluginAction<TerminalCreateResult>({ formatError: formatErrorMessage, notifyError: !onError, onError })
  const create = (input: CreateTerminalInput, created: (id: string) => void) => action.run('create', {
    ...input, requestId: requestId(prefix),
  }, {
    key: input.presetId,
    onSuccess: ({ item }) => {
      setRecent(prev => recordRecentCwd(prev, input.nodeId, input.cwd))
      created(item.id)
    },
  })
  return { create, recentCwds, submitting: action.pending, launchingPresetId: action.pendingKey }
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
  const rename = usePluginAction({ formatError: formatErrorMessage, onSuccess: () => setRenamingItem(null) })
  const [confirmPruneOpen, setConfirmPruneOpen] = useState(false)
  const prune = usePluginAction({ formatError: formatErrorMessage, notifyError: true, onSuccess: () => setConfirmPruneOpen(false) })

  const restart = useCallback(async (item: TerminalListItem): Promise<void> => {
    try { await ctx.callAction('restart', { id: item.id, expectedGeneration: item.generation }) }
    catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
  }, [ctx])

  const duplicate = useCallback(async (item: TerminalListItem): Promise<void> => {
    try {
      const res = (await ctx.callAction('duplicate', {
        id: item.id, requestId: requestId(requestIdPrefix),
      })) as TerminalCreateResult
      if (res.item.id) onDuplicated?.(res.item.id)
    } catch (err) { ctx.notify(formatErrorMessage(err), 'error') }
  }, [ctx, requestIdPrefix, onDuplicated])

  // Clean exits can be closed concurrently, independently of the confirmation dialog.
  const executeClose = async (item: TerminalListItem) => {
    setClosing(true)
    try {
      await ctx.callAction('close', { id: item.id })
      setPendingCloseItem(current => current?.id === item.id ? null : current)
      onClosed?.(item)
    } catch (error) { ctx.notify(formatErrorMessage(error), 'error') }
    finally { setClosing(false) }
  }
  return {
    restart, duplicate, pendingCloseItem, setPendingCloseItem, closing, executeClose,
    requestClose(item: TerminalListItem) {
      if (item.processState === 'exited' && item.exitCode === 0) void executeClose(item)
      else setPendingCloseItem(item)
    },
    renamingItem, setRenamingItem, renameDraft, setRenameDraft, renaming: rename.pending, renameError: rename.error,
    startRename(item: TerminalListItem) {
      setRenamingItem(item)
      setRenameDraft(item.title)
      rename.clearError()
    },
    confirmRename() {
      const title = renameDraft.trim()
      if (renamingItem && title) void rename.run('rename', { id: renamingItem.id, title })
    },
    confirmPruneOpen, setConfirmPruneOpen, pruningExited: prune.pending,
    confirmPruneExited: (nodeId = 'all') => prune.run('prune_exited', nodeId === 'all' ? {} : { nodeId }),
  }
}
