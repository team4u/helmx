import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useHasOpenOverlay } from '@helmx/ui'
import { EMPTY_COMPOSER_DIRTY_SUMMARY, getComposerDirtySummary, subscribeComposerDirty } from '../conversation/conversation-stores.js'
import { EMPTY_RIGHT_STAGE_DIRTY_KEYS, getRightStageDirtyKeys, subscribeRightStageDirty } from '../conversation/conversation-stores.js'
import { EMPTY_STANDBY_DIRTY_KEYS, standbyDirtyDraftKeys, standbyDraftKey, subscribeStandbyDrafts } from '../conversation/conversation-stores.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { useActiveModal, useAuthConnection, useLocationTargets, useRightStage, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH } from '../lib/types.js'
import { useMinWidthMediaQuery } from '../lib/use-media-query.js'
import {
  applyProbeResult,
  buildVersionReloadUrl,
  claimFingerprintAutoReload,
  detectDocumentProductionEntry,
  initialVersionWatchState,
  isComposerManagedInput,
  isTextInputElement,
  probeAllowed,
  probeLatestIndexEntry,
  readTextInputValue,
  resolveVersionDeferReason,
  shouldReloadNow,
  versionUpdatePending,
  versionWatchTimings,
  type VersionDeferReason,
  type VersionReloadLocation,
  type VersionWatchState,
} from './version-watch-model.js'

const safeSessionStorage = (): Storage | null => { try { return sessionStorage } catch { return null } }

export interface VersionWatcherOptions { initialEntry?: string | null; reload?: () => void; location?: VersionReloadLocation }
export type { VersionDeferReason }
export interface VersionWatcherView {
  updateAvailable: boolean
  deferReason: VersionDeferReason
  reloadNow: () => void
  probeNow: () => void
  preloadError: boolean
  clearPreloadError: () => void
}

export function useVersionWatcher(options: VersionWatcherOptions = {}): VersionWatcherView {
  const { kernelBootId } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen, rightMaximized } = useLocationTargets()
  const rightStage = useRightStage()
  const workspaceTabs = useWorkspaceTabs()
  const activeModal = useActiveModal()
  const { pushNotice } = useStoreActions()
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const hasOpenOverlay = useHasOpenOverlay()
  const { t } = useWebLocale()

  const composerSummary = useSyncExternalStore(subscribeComposerDirty, getComposerDirtySummary, () => EMPTY_COMPOSER_DIRTY_SUMMARY)
  const standbyDirtyKeys = useSyncExternalStore(subscribeStandbyDrafts, standbyDirtyDraftKeys, () => EMPTY_STANDBY_DIRTY_KEYS)
  const rightStageDirtyKeys = useSyncExternalStore(subscribeRightStageDirty, getRightStageDirtyKeys, () => EMPTY_RIGHT_STAGE_DIRTY_KEYS)

  const primaryVisible = !(rightOpen && isInlineRightStage && rightMaximized)
  const visibleConvIds = useMemo(() => {
    const ids = new Set<number>()
    if (primaryVisible && primaryTarget.kind === 'conversation') ids.add(primaryTarget.conversationId)
    const activeRight = rightOpen ? activeRightStageFrame(rightStage) : null
    if (activeRight?.kind === 'conversation') ids.add(activeRight.conversationId)
    return ids
  }, [primaryVisible, primaryTarget, rightOpen, rightStage])

  const visibleStandbyKeys = useMemo(() => {
    const keys = new Set<string>()
    if (primaryVisible && primaryTarget.kind === 'agent') keys.add(standbyDraftKey({ panel: 'primary', ...primaryTarget }))
    if (rightOpen && rightTarget?.kind === 'agent') keys.add(standbyDraftKey({ panel: 'split', ...rightTarget }))
    return keys
  }, [primaryVisible, primaryTarget, rightOpen, rightTarget])

  const dirtyPrimaryTabKeys = useMemo(() => workspaceTabs.strip.tabs.filter((tab) => tab.dirty === true).map((tab) => tab.key), [workspaceTabs.strip.tabs])
  const draftDirty = composerSummary.anyDirty || standbyDirtyKeys.length > 0 || dirtyPrimaryTabKeys.length > 0 || rightStageDirtyKeys.length > 0
  const modalOpen = activeModal !== null || (rightOpen && !isInlineRightStage) || hasOpenOverlay

  const focusBaselineRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const composingRef = useRef(false)
  const [focusedInputDirty, setFocusedInputDirty] = useState(false)
  const focusedDirtyRef = useRef(focusedInputDirty)
  focusedDirtyRef.current = focusedInputDirty

  const syncFocusedInputDirty = useCallback((): boolean => {
    let next = false
    if (typeof document !== 'undefined') {
      const active = document.activeElement
      if (!isTextInputElement(active) || !isElementVisibleInDocument(active)) {
        composingRef.current = false
      } else if (isComposerManagedInput(active)) {
        next = composingRef.current
      } else if (composingRef.current) {
        next = true
      } else {
        const baselines = focusBaselineRef.current
        if (!baselines.has(active)) baselines.set(active, readTextInputValue(active))
        else {
          const base = baselines.get(active)!
          const cur = readTextInputValue(active)
          next = cur !== base && (cur.trim() !== '' || base.trim() !== '')
        }
      }
    }
    if (next !== focusedDirtyRef.current) { focusedDirtyRef.current = next; setFocusedInputDirty(next) }
    return next
  }, [])

  const [currentEntry] = useState<string | null>(() =>
    options.initialEntry !== undefined ? options.initialEntry : typeof document === 'undefined' ? null : detectDocumentProductionEntry(document),
  )
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const [preloadError, setPreloadError] = useState(false)

  const stateRef = useRef<VersionWatchState>(currentEntry !== null ? initialVersionWatchState(currentEntry) : { currentEntry: '', latestEntry: null })
  const latestRef = useRef({ t, draftDirty, modalOpen, pushNotice, reload: options.reload, location: options.location })
  latestRef.current = { t, draftDirty, modalOpen, pushNotice, reload: options.reload, location: options.location }

  const pendingRef = useRef(false)
  const preloadProbePendingRef = useRef(false)
  const reloadTriggeredRef = useRef(false)
  const probingRef = useRef(false)
  const probeQueuedRef = useRef(false)
  const lastProbeAtRef = useRef<number | null>(null)
  const bootIdSeenRef = useRef<string | null>(null)
  const reloadAttemptsRef = useRef(0)
  const escalateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRef = useRef(true)

  const clearEscalation = useCallback(() => {
    if (escalateTimerRef.current !== null) { clearTimeout(escalateTimerRef.current); escalateTimerRef.current = null }
  }, [])
  useEffect(() => { activeRef.current = true; return () => { activeRef.current = false; clearEscalation() } }, [clearEscalation])

  const issueReloadNavigation = useCallback(function navigate(): void {
    clearEscalation()
    const attempt = ++reloadAttemptsRef.current
    if (latestRef.current.reload) { latestRef.current.reload(); return }
    const loc = latestRef.current.location ?? (typeof window !== 'undefined' ? window.location : undefined)
    if (!loc) return
    loc.replace(buildVersionReloadUrl(loc, attempt === 1 ? null : `${Date.now().toString(36)}-${attempt}`))
    if (attempt !== 1) return
    escalateTimerRef.current = setTimeout(() => {
      escalateTimerRef.current = null
      if (!activeRef.current || !pendingRef.current || latestRef.current.draftDirty || latestRef.current.modalOpen || syncFocusedInputDirty()) return
      navigate()
    }, versionWatchTimings.reloadEscalateMs)
  }, [clearEscalation, syncFocusedInputDirty])

  const settle = useCallback(() => {
    const pending = versionUpdatePending(stateRef.current)
    if (pending !== pendingRef.current) { pendingRef.current = pending; setUpdateAvailable(pending) }
    const focusDirty = syncFocusedInputDirty()
    if (!shouldReloadNow({ pending, dirty: latestRef.current.draftDirty || latestRef.current.modalOpen || focusDirty, reloadTriggered: reloadTriggeredRef.current })) return
    if (claimFingerprintAutoReload(safeSessionStorage(), stateRef.current.latestEntry) && !reloadTriggeredRef.current) {
      reloadTriggeredRef.current = true
      issueReloadNavigation()
    }
  }, [issueReloadNavigation, syncFocusedInputDirty])

  const runProbe = useCallback(async () => {
    if (currentEntry === null) return
    if (probingRef.current) { probeQueuedRef.current = true; return }
    probingRef.current = true
    try {
      do {
        probeQueuedRef.current = false
        const entry = await probeLatestIndexEntry({ fetchHtml: (url, init) => fetch(url, init) })
        if (!activeRef.current) return
        stateRef.current = applyProbeResult(stateRef.current, entry)
        if (versionUpdatePending(stateRef.current)) {
          preloadProbePendingRef.current = false
          setPreloadError(false)
        } else if (preloadProbePendingRef.current && !probeQueuedRef.current) {
          preloadProbePendingRef.current = false
          setPreloadError(true)
          latestRef.current.pushNotice({ type: 'notification', level: 'warning', title: latestRef.current.t('shell.version.preloadErrorTitle'), body: latestRef.current.t('shell.version.preloadErrorBody') })
        }
        settle()
      } while (probeQueuedRef.current && activeRef.current)
    } finally { probingRef.current = false }
  }, [currentEntry, settle])

  useEffect(() => {
    if (currentEntry === null) return
    const prev = bootIdSeenRef.current
    bootIdSeenRef.current = kernelBootId
    if (kernelBootId !== null && prev !== null && prev !== kernelBootId) void runProbe()
  }, [kernelBootId, currentEntry, runProbe])

  useEffect(() => { if (currentEntry !== null && !draftDirty && !modalOpen && !focusedInputDirty) settle() }, [draftDirty, modalOpen, focusedInputDirty, currentEntry, settle])

  useEffect(() => {
    if (currentEntry === null || !focusedInputDirty || typeof document === 'undefined') return
    const timer = setInterval(syncFocusedInputDirty, 150)
    return () => clearInterval(timer)
  }, [currentEntry, focusedInputDirty, syncFocusedInputDirty])

  useEffect(() => {
    if (currentEntry === null) return
    const probeThrottled = () => {
      if (!probeAllowed(Date.now(), lastProbeAtRef.current, versionWatchTimings.visibilityThrottleMs)) return
      lastProbeAtRef.current = Date.now()
      void runProbe()
    }
    const clearFocus = (e: Event) => { if (e.target instanceof Element) focusBaselineRef.current.delete(e.target); composingRef.current = false; syncFocusedInputDirty() }
    const listeners: Array<[EventTarget, string, EventListener, boolean?]> = [
      [document, 'visibilitychange', () => { if (!document.hidden) probeThrottled() }],
      [window, 'focus', probeThrottled],
      [window, 'blur', () => { syncFocusedInputDirty() }],
      [window, 'vite:preloadError', (e) => { e.preventDefault(); preloadProbePendingRef.current = true; void runProbe() }],
      [document, 'focusin', (e) => {
        if (e.target instanceof Element && isTextInputElement(e.target) && !focusBaselineRef.current.has(e.target)) focusBaselineRef.current.set(e.target, readTextInputValue(e.target))
        composingRef.current = false; syncFocusedInputDirty()
      }],
      [document, 'focusout', clearFocus],
      [document, 'blur', clearFocus, true],
      [document, 'input', () => { syncFocusedInputDirty() }],
      [document, 'compositionstart', (e) => {
        if (isTextInputElement(document.activeElement) || (e.target instanceof Element && isTextInputElement(e.target))) { composingRef.current = true; syncFocusedInputDirty() }
      }],
      [document, 'compositionend', () => { composingRef.current = false; syncFocusedInputDirty() }],
    ]
    syncFocusedInputDirty()
    for (const [target, type, fn, cap] of listeners) target.addEventListener(type, fn, cap)
    const timer = setInterval(() => { if (!document.hidden) void runProbe() }, versionWatchTimings.pollIntervalMs)
    return () => { for (const [target, type, fn, cap] of listeners) target.removeEventListener(type, fn, cap); clearInterval(timer) }
  }, [currentEntry, runProbe, issueReloadNavigation, settle, syncFocusedInputDirty])

  const foregroundDraft =
    composerSummary.hasUnscopedDirty ||
    composerSummary.conversationIds.some((id) => visibleConvIds.has(id)) ||
    standbyDirtyKeys.some((key) => visibleStandbyKeys.has(key)) ||
    (primaryVisible && dirtyPrimaryTabKeys.includes(workspaceTabs.strip.activeKey)) ||
    (rightOpen && rightStageDirtyKeys.includes(rightStage.activeKey)) ||
    focusedInputDirty
  const deferReason = resolveVersionDeferReason({ foregroundDraft, backgroundDraft: !foregroundDraft && draftDirty, modalOpen })
  const clearPreloadError = useCallback(() => setPreloadError(false), [])
  const probeNow = useCallback(() => { void runProbe() }, [runProbe])

  return {
    updateAvailable: currentEntry !== null && updateAvailable,
    deferReason: currentEntry !== null ? deferReason : null,
    reloadNow: issueReloadNavigation,
    probeNow,
    preloadError: currentEntry !== null && preloadError,
    clearPreloadError,
  }
}
