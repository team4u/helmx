/**
 * 版本感知装配 hook（App 根挂载一次；纯逻辑见 version-watch-model.ts）。
 * 本模块只导出 hook 与纯类型（无组件），保持 .ts Fast Refresh 约定。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useHasOpenOverlay } from '@helmx/ui'
import {
  EMPTY_COMPOSER_DIRTY_SUMMARY,
  getComposerDirtySummary,
  subscribeComposerDirty,
} from '../conversation/composer-dirty.js'
import {
  EMPTY_RIGHT_STAGE_DIRTY_KEYS,
  getRightStageDirtyKeys,
  subscribeRightStageDirty,
} from '../conversation/right-stage-dirty.js'
import {
  EMPTY_STANDBY_DIRTY_KEYS,
  standbyDirtyDraftKeys,
  standbyDraftKey,
  subscribeStandbyDrafts,
} from '../conversation/standby-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isElementVisibleInDocument } from '../lib/dom-visibility.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import {
  useActiveModal,
  useAuthConnection,
  useLocationTargets,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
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

function safeSessionStorage(): Storage | null {
  try {
    return sessionStorage
  } catch {
    return null
  }
}

export interface VersionWatcherOptions {
  initialEntry?: string | null
  reload?: () => void
  location?: VersionReloadLocation
}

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

  const composerSummary = useSyncExternalStore(
    subscribeComposerDirty,
    getComposerDirtySummary,
    () => EMPTY_COMPOSER_DIRTY_SUMMARY,
  )
  const standbyDirtyKeys = useSyncExternalStore(
    subscribeStandbyDrafts,
    standbyDirtyDraftKeys,
    () => EMPTY_STANDBY_DIRTY_KEYS,
  )
  const rightStageDirtyKeys = useSyncExternalStore(
    subscribeRightStageDirty,
    getRightStageDirtyKeys,
    () => EMPTY_RIGHT_STAGE_DIRTY_KEYS,
  )

  const primaryVisible = !(rightOpen && isInlineRightStage && rightMaximized)
  const visibleConversationIds = useMemo(() => {
    const ids = new Set<number>()
    if (primaryVisible && primaryTarget.kind === 'conversation') ids.add(primaryTarget.conversationId)
    const activeRight = rightOpen ? activeRightStageFrame(rightStage) : null
    if (activeRight?.kind === 'conversation') ids.add(activeRight.conversationId)
    return ids
  }, [primaryVisible, primaryTarget, rightOpen, rightStage])

  const visibleStandbyKeys = useMemo(() => {
    const keys = new Set<string>()
    if (primaryVisible && primaryTarget.kind === 'agent') {
      keys.add(standbyDraftKey({ panel: 'primary', ...primaryTarget }))
    }
    if (rightOpen && rightTarget?.kind === 'agent') {
      keys.add(standbyDraftKey({ panel: 'split', ...rightTarget }))
    }
    return keys
  }, [primaryVisible, primaryTarget, rightOpen, rightTarget])

  const dirtyPrimaryTabKeys = useMemo(
    () => workspaceTabs.strip.tabs.filter((tab) => tab.dirty === true).map((tab) => tab.key),
    [workspaceTabs.strip.tabs],
  )
  const draftDirty =
    composerSummary.anyDirty ||
    standbyDirtyKeys.length > 0 ||
    dirtyPrimaryTabKeys.length > 0 ||
    rightStageDirtyKeys.length > 0
  const modalOpen = activeModal !== null || (rightOpen && !isInlineRightStage) || hasOpenOverlay

  // 焦点输入保护：聚焦可见非托管文本框且相对基线有修改（或 IME 组合中）时置脏。
  const focusBaselineRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const composingRef = useRef(false)
  const evaluateFocusedInputDirty = useCallback((): boolean => {
    if (typeof document === 'undefined') return false
    const active = document.activeElement
    if (!isTextInputElement(active) || !isElementVisibleInDocument(active)) {
      composingRef.current = false
      return false
    }
    if (isComposerManagedInput(active)) return composingRef.current
    if (composingRef.current) return true
    const baselines = focusBaselineRef.current
    if (!baselines.has(active)) {
      baselines.set(active, readTextInputValue(active))
      return false
    }
    const baseline = baselines.get(active)!
    const currentText = readTextInputValue(active)
    return currentText !== baseline && (currentText.trim() !== '' || baseline.trim() !== '')
  }, [])

  const [focusedInputDirty, setFocusedInputDirty] = useState(false)
  const focusedInputDirtyRef = useRef(focusedInputDirty)
  focusedInputDirtyRef.current = focusedInputDirty
  const syncFocusedInputDirty = useCallback((): boolean => {
    const next = evaluateFocusedInputDirty()
    if (next !== focusedInputDirtyRef.current) {
      focusedInputDirtyRef.current = next
      setFocusedInputDirty(next)
    }
    return next
  }, [evaluateFocusedInputDirty])

  const [currentEntry] = useState<string | null>(() =>
    options.initialEntry !== undefined
      ? options.initialEntry
      : typeof document === 'undefined'
        ? null
        : detectDocumentProductionEntry(document),
  )
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const [preloadError, setPreloadError] = useState(false)

  const stateRef = useRef<VersionWatchState>(
    currentEntry !== null ? initialVersionWatchState(currentEntry) : { currentEntry: '', latestEntry: null },
  )
  const latestRef = useRef({
    t,
    draftDirty,
    modalOpen,
    pushNotice,
    reload: options.reload,
    location: options.location,
  })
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

  const clearReloadEscalation = useCallback((): void => {
    if (escalateTimerRef.current !== null) {
      clearTimeout(escalateTimerRef.current)
      escalateTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    activeRef.current = true
    return () => {
      activeRef.current = false
      clearReloadEscalation()
    }
  }, [clearReloadEscalation])

  const issueReloadNavigation = useCallback(
    function navigate(): void {
      clearReloadEscalation()
      const attempt = ++reloadAttemptsRef.current
      if (latestRef.current.reload !== undefined) {
        latestRef.current.reload()
        return
      }
      const loc = latestRef.current.location ?? (typeof window !== 'undefined' ? window.location : undefined)
      if (loc === undefined) return
      const nonce = attempt === 1 ? null : `${Date.now().toString(36)}-${attempt}`
      loc.replace(buildVersionReloadUrl(loc, nonce))
      if (attempt !== 1) return
      escalateTimerRef.current = setTimeout(() => {
        escalateTimerRef.current = null
        if (!activeRef.current || !pendingRef.current) return
        if (latestRef.current.draftDirty || latestRef.current.modalOpen || syncFocusedInputDirty()) return
        navigate()
      }, versionWatchTimings.reloadEscalateMs)
    },
    [clearReloadEscalation, syncFocusedInputDirty],
  )

  const settle = useCallback((): void => {
    const fingerprintPending = versionUpdatePending(stateRef.current)
    if (fingerprintPending !== pendingRef.current) {
      pendingRef.current = fingerprintPending
      setUpdateAvailable(fingerprintPending)
    }
    const focusDirty = syncFocusedInputDirty()
    if (
      !shouldReloadNow({
        pending: fingerprintPending,
        dirty: latestRef.current.draftDirty || latestRef.current.modalOpen || focusDirty,
        reloadTriggered: reloadTriggeredRef.current,
      })
    ) {
      return
    }
    if (claimFingerprintAutoReload(safeSessionStorage(), stateRef.current.latestEntry)) {
      if (!reloadTriggeredRef.current) {
        reloadTriggeredRef.current = true
        issueReloadNavigation()
      }
    }
  }, [issueReloadNavigation, syncFocusedInputDirty])

  const runProbe = useCallback(async (): Promise<void> => {
    if (currentEntry === null) return
    if (probingRef.current) {
      probeQueuedRef.current = true
      return
    }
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
          latestRef.current.pushNotice({
            type: 'notification',
            level: 'warning',
            title: latestRef.current.t('shell.version.preloadErrorTitle'),
            body: latestRef.current.t('shell.version.preloadErrorBody'),
          })
        }
        settle()
      } while (probeQueuedRef.current && activeRef.current)
    } finally {
      probingRef.current = false
    }
  }, [currentEntry, settle])

  useEffect(() => {
    if (currentEntry === null) return
    const prev = bootIdSeenRef.current
    bootIdSeenRef.current = kernelBootId
    if (kernelBootId !== null && prev !== null && prev !== kernelBootId) void runProbe()
  }, [kernelBootId, currentEntry, runProbe])

  useEffect(() => {
    if (currentEntry !== null && !draftDirty && !modalOpen && !focusedInputDirty) settle()
  }, [draftDirty, modalOpen, focusedInputDirty, currentEntry, settle])

  useEffect(() => {
    if (currentEntry === null || !focusedInputDirty || typeof document === 'undefined') return
    const checkTimer = setInterval(() => {
      syncFocusedInputDirty()
    }, 150)
    return () => clearInterval(checkTimer)
  }, [currentEntry, focusedInputDirty, syncFocusedInputDirty])

  useEffect(() => {
    if (currentEntry === null) return
    const probeThrottled = (): void => {
      if (!probeAllowed(Date.now(), lastProbeAtRef.current, versionWatchTimings.visibilityThrottleMs)) return
      lastProbeAtRef.current = Date.now()
      void runProbe()
    }
    const clearFocusTarget = (event: Event): void => {
      if (event.target instanceof Element) focusBaselineRef.current.delete(event.target)
      composingRef.current = false
      syncFocusedInputDirty()
    }
    const listeners: Array<[EventTarget, string, EventListener, boolean?]> = [
      [document, 'visibilitychange', () => { if (!document.hidden) probeThrottled() }],
      [window, 'focus', probeThrottled],
      [window, 'blur', () => { syncFocusedInputDirty() }],
      [window, 'vite:preloadError', (event) => {
        event.preventDefault()
        preloadProbePendingRef.current = true
        void runProbe()
      }],
      [document, 'focusin', (event) => {
        const target = event.target
        if (target instanceof Element && isTextInputElement(target) && !focusBaselineRef.current.has(target)) {
          focusBaselineRef.current.set(target, readTextInputValue(target))
        }
        composingRef.current = false
        syncFocusedInputDirty()
      }],
      [document, 'focusout', clearFocusTarget],
      [document, 'blur', clearFocusTarget, true],
      [document, 'input', () => { syncFocusedInputDirty() }],
      [document, 'compositionstart', (event) => {
        if (isTextInputElement(document.activeElement) || (event.target instanceof Element && isTextInputElement(event.target))) {
          composingRef.current = true
          syncFocusedInputDirty()
        }
      }],
      [document, 'compositionend', () => {
        composingRef.current = false
        syncFocusedInputDirty()
      }],
    ]

    syncFocusedInputDirty()
    for (const [target, type, handler, capture] of listeners) {
      target.addEventListener(type, handler, capture)
    }
    const timer = setInterval(() => {
      if (!document.hidden) void runProbe()
    }, versionWatchTimings.pollIntervalMs)
    return () => {
      for (const [target, type, handler, capture] of listeners) {
        target.removeEventListener(type, handler, capture)
      }
      clearInterval(timer)
    }
  }, [currentEntry, runProbe, issueReloadNavigation, settle, syncFocusedInputDirty])

  const foregroundDraft =
    composerSummary.hasUnscopedDirty ||
    composerSummary.conversationIds.some((id) => visibleConversationIds.has(id)) ||
    standbyDirtyKeys.some((key) => visibleStandbyKeys.has(key)) ||
    (primaryVisible && dirtyPrimaryTabKeys.includes(workspaceTabs.strip.activeKey)) ||
    (rightOpen && rightStageDirtyKeys.includes(rightStage.activeKey)) ||
    focusedInputDirty
  const deferReason: VersionDeferReason = resolveVersionDeferReason({
    foregroundDraft,
    backgroundDraft: !foregroundDraft && draftDirty,
    modalOpen,
  })
  const clearPreloadError = useCallback((): void => setPreloadError(false), [])
  const probeNow = useCallback((): void => { void runProbe() }, [runProbe])

  return {
    updateAvailable: currentEntry !== null && updateAvailable,
    deferReason: currentEntry !== null ? deferReason : null,
    reloadNow: issueReloadNavigation,
    probeNow,
    preloadError: currentEntry !== null && preloadError,
    clearPreloadError,
  }
}
