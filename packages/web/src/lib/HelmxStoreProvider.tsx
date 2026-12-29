import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as HelmxPluginClient from '@helmx/plugin-client'
import * as HelmxUi from '@helmx/ui'
import { guardTopicUnload } from '../conversation/agent-standby/standby-session.js'
import { clearOmniboxQueryHistory } from '../omnibox/query-history.js'
import { registerBrowserNotificationNavigator } from './browser-notification.js'
import { HelmxExternalStore, type StoreBootLocation } from './helmx-store.js'
import { PluginClientHostBridge } from './plugin-host-bridge.js'
import { PreviewHistoryContext } from './preview-model.js'
import { collectRightStageConversationIds } from './right-stage-model.js'
import {
  HelmxExternalStoreContext, useActiveModal, useAuthenticated, useConversationDetail, useHighlightedEntry,
  useHomeLandingPending, useLocationState, useLocationTargets, useProfilesSlice, useRightStage, useSseConnected,
  useThemePreferencesState,
} from './store-context.js'
import { applyDocumentLocale } from './theme-preferences.js'
import { modalConversationId } from './types.js'
import { persistedModal, formatLocationHash, isSameLocationState, parseLocationHash, readBootLocation, shouldPushLocationHistory, SYMMETRIC_BACK_FALLBACK_MS, type WorkspaceLocationState } from './url-hash-model.js'
import { useGlobalShortcuts } from './use-global-shortcuts.js'
import { useSseEvents } from './use-sse-events.js'
import { useUnreadSync } from './use-unread-sync.js'

const HELMX_PREV_HASH_KEY = '__helmxPrevHash'
// A preview chain belongs to the current browser entry. Never step past its original page.
const readPreviewDepth = (): number => {
  if (typeof window === 'undefined') return 0
  const depth: unknown = window.history.state?.helmxPreviewDepth
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth > 0 && depth < window.history.length ? depth : 0
}
interface PendingSymmetricBack { expectedHash: string; closingPreview?: true; superseded: boolean; timer: ReturnType<typeof setTimeout> | null }

const readHistoryPrevHash = (): string | null => {
  const s = window.history.state as Record<string, unknown> | null
  return s && typeof s === 'object' && typeof s[HELMX_PREV_HASH_KEY] === 'string' ? (s[HELMX_PREV_HASH_KEY] as string) : null
}

function readPreviewHistory() {
  const depth = readPreviewDepth()
  const chain: unknown = typeof window === 'undefined' ? undefined : window.history.state?.helmxPreviewChain
  const previousHash = depth > 0 ? readHistoryPrevHash() : null
  return {
    depth,
    chain: typeof chain === 'string' ? chain : undefined,
    back: previousHash !== null && !!persistedModal(parseLocationHash(previousHash).activeModal),
  }
}

function HomeLandingWatcher({ store, bareRoot }: { store: HelmxExternalStore; bareRoot: boolean }) {
  const pendingRef = useRef(true)
  const authenticated = useAuthenticated()
  const { profilesLoaded } = useProfilesSlice()
  const sseConnected = useSseConnected()
  useEffect(() => {
    if (!pendingRef.current || !authenticated || !profilesLoaded || !sseConnected) return
    pendingRef.current = false
    store.settleHomeLanding(bareRoot)
  }, [authenticated, profilesLoaded, sseConnected, store, bareRoot])
  return null
}

function HighlightedEntryWatcher({ store }: { store: HelmxExternalStore }) {
  const highlightedEntry = useHighlightedEntry()
  const detail = useConversationDetail(highlightedEntry?.conversationId)
  useEffect(() => {
    if (highlightedEntry) store.navActions.stepHighlightedEntry()
  }, [store, highlightedEntry, detail])
  return null
}

function HelmxStoreEffects({ store, boot, onHistory }: { store: HelmxExternalStore; boot: StoreBootLocation; onHistory: (pushed: boolean) => void }) {
  const authenticated = useAuthenticated()
  const { primaryTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const locationState = useLocationState()
  const homeLandingPending = useHomeLandingPending()
  const { locale, localePreference } = useThemePreferencesState()
  useEffect(() => authenticated ? guardTopicUnload(store.uiState) : undefined, [authenticated, store])

  useEffect(() => { applyDocumentLocale(locale) }, [locale])

  useEffect(() => {
    // A hosted editor may keep tabDirty=true across many keystrokes. Capture
    // input before the plugin handler can navigate away from its current frame.
    const edited = (event: Event) => {
      if (!(event.target instanceof Element)) return
      const key = event.target.closest<HTMLElement>('[data-screen-tab-key]')?.dataset.screenTabKey
      if (event.target.closest('.right-stage-frame[data-right-frame-visible="true"]')) {
        store.navActions.editorChanged('split', store.getRightStage().activeKey)
      } else if (key) store.navActions.editorChanged('primary', key)
    }
    document.addEventListener('input', edited, true)
    return () => document.removeEventListener('input', edited, true)
  }, [store])

  useEffect(() => {
    if (typeof window === 'undefined' || localePreference !== 'auto') return
    const handler = () => store.handleBrowserLanguageChange()
    window.addEventListener('languagechange', handler)
    return () => window.removeEventListener('languagechange', handler)
  }, [localePreference, store])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = (e: MediaQueryListEvent) => store.handleSystemThemeChange(e.matches)
    media.addEventListener('change', handler)
    return () => media.removeEventListener('change', handler)
  }, [store])

  useEffect(() => { if (authenticated) void store.actions.refreshAssets() }, [authenticated, store])

  useEffect(() => {
    const visible = new Set<number>()
    if (primaryTarget.kind === 'conversation') visible.add(primaryTarget.conversationId)
    if (rightOpen) for (const id of collectRightStageConversationIds(rightStage)) visible.add(id)
    const modalId = modalConversationId(activeModal)
    if (modalId !== undefined) visible.add(modalId)
    store.requests.syncVisibleConversations(visible)
  }, [primaryTarget, rightOpen, rightStage, activeModal, store])

  const unreadSync = useUnreadSync({ store, authenticated, primaryTarget, rightOpen, rightStage, activeModal })
  const { resetUnreadSync } = unreadSync

  useEffect(() => { void store.checkAuth() }, [store])

  const pendingBackRef = useRef<PendingSymmetricBack | null>(null)
  const previewChainSeq = useRef(0)
  const writeLocationToHistory = useCallback((from: WorkspaceLocationState, next: WorkspaceLocationState, allowBack: boolean): string | null => {
    const nextHash = formatLocationHash(next)
    const override = store.pendingHistoryMode
    if (override === 'push' || (override === null && shouldPushLocationHistory(from, next))) {
      const previous = persistedModal(from.activeModal) ? readPreviewHistory() : null
      const preview = persistedModal(next.activeModal) ? {
        helmxPreviewDepth: (previous?.depth ?? 0) + 1,
        helmxPreviewChain: previous?.chain ?? `${Date.now()}:${++previewChainSeq.current}`,
      } : undefined
      window.history.pushState({ [HELMX_PREV_HASH_KEY]: window.location.hash, ...preview }, '', nextHash)
      onHistory(true)
    } else if (allowBack && override === null && readHistoryPrevHash() === nextHash) {
      return nextHash
    } else {
      window.history.replaceState(override === 'replace' ? null : window.history.state, '', nextHash)
    }
    return null
  }, [store, onHistory])

  const clearPendingBack = useCallback(() => {
    const p = pendingBackRef.current
    if (p) { if (p.timer !== null) clearTimeout(p.timer); pendingBackRef.current = null }
  }, [])

  const flushLatestLocation = useCallback(() => {
    const latest = store.getLocationState()
    if (window.location.hash !== formatLocationHash(latest)) writeLocationToHistory(parseLocationHash(window.location.hash), latest, false)
    store.pendingHistoryMode = null
    store.lastSyncedLocation = latest
  }, [store, writeLocationToHistory])

  useEffect(() => clearPendingBack, [clearPendingBack])

  const logout = useCallback(() => {
    clearPendingBack()
    clearOmniboxQueryHistory()
    store.prepareLogoutHistoryReset()
    resetUnreadSync()
    window.history.replaceState(null, '', '#/settings/profiles')
    store.finishLogoutStateReset()
    onHistory(true)
  }, [clearPendingBack, resetUnreadSync, store, onHistory])

  useEffect(() => {
    window.addEventListener('helmx:unauthorized', logout)
    return () => window.removeEventListener('helmx:unauthorized', logout)
  }, [logout])

  useEffect(() => registerBrowserNotificationNavigator((url) => {
    if (!url.startsWith('/#')) return
    const parsed = parseLocationHash(url.slice(1))
    if (isSameLocationState(parsed, store.lastSyncedLocation)) return
    clearPendingBack()
    store.navActions.applyExternalLocation(parsed)
  }), [clearPendingBack, store])

  useEffect(() => {
    const applyUrl = () => {
      onHistory(false)
      const pending = pendingBackRef.current
      if (pending) {
        if (pending.timer !== null) clearTimeout(pending.timer)
        pendingBackRef.current = null
        if (pending.closingPreview) {
          if (window.location.hash !== pending.expectedHash) store.pendingHistoryMode = 'replace'
          flushLatestLocation()
          onHistory(false)
          return
        }
        if (pending.superseded) { flushLatestLocation(); return }
        if (window.location.hash === pending.expectedHash) return
      }
      const parsed = parseLocationHash(window.location.hash)
      if (!isSameLocationState(parsed, store.lastSyncedLocation)) {
        // Browser Back has already moved the history cursor. Restore the editor entry before
        // asking the top layer to close, so cancelling leaves the draft and URL together.
        const editor = !store.lastSyncedLocation.activeModal && Array.from(document.querySelectorAll<HTMLElement>('[data-editor-guard]'))
          .findLast(el => !el.closest('[hidden], [inert]'))
        if (editor) {
          store.pendingHistoryMode = 'push'
          flushLatestLocation()
          if (editor.dataset.editorGuard === 'dirty') HelmxUi.dispatchCloseWatcherEscape(editor)
          return
        }
        store.navActions.applyExternalLocation(parsed)
        // A navigation redirected to the already-visible editor has no location change effect.
        if (store.pendingHistoryMode === 'replace') flushLatestLocation()
      }
    }
    window.addEventListener('hashchange', applyUrl)
    window.addEventListener('popstate', applyUrl)
    return () => { window.removeEventListener('hashchange', applyUrl); window.removeEventListener('popstate', applyUrl) }
  }, [flushLatestLocation, store, onHistory])

  useEffect(() => {
    // A newer navigation may have committed between render and this passive effect.
    if (!authenticated || locationState !== store.getLocationState() || (boot.bareRoot && homeLandingPending)) return
    const nextHash = formatLocationHash(locationState)
    if (pendingBackRef.current) { pendingBackRef.current.superseded = true; return }
    if (nextHash === window.location.hash) { store.lastSyncedLocation = locationState; store.pendingHistoryMode = null; return }
    const from = store.lastSyncedLocation
    const leavingReader = !!persistedModal(from.activeModal) && locationState.activeModal === null && store.pendingHistoryMode !== 'replace'
    const steps = leavingReader ? readPreviewDepth() : 0
    const sourceHash = formatLocationHash({ ...from, activeModal: null })
    if (leavingReader && steps === 0) store.pendingHistoryMode = 'replace'
    const backHash = steps ? sourceHash : writeLocationToHistory(from, locationState, true)
    store.pendingHistoryMode = steps && backHash !== nextHash ? 'push' : null
    store.lastSyncedLocation = locationState
    if (backHash !== null) {
      const pending: PendingSymmetricBack = {
        expectedHash: backHash, superseded: false, timer: null,
        ...(steps ? { closingPreview: true } : {}),
      }
      pendingBackRef.current = pending
      pending.timer = setTimeout(() => {
        if (pendingBackRef.current !== pending) return
        pendingBackRef.current = null
        if (steps) store.pendingHistoryMode = 'replace'
        flushLatestLocation()
        onHistory(false)
      }, SYMMETRIC_BACK_FALLBACK_MS)
      window.history.go(-(steps || 1))
    }
  }, [authenticated, boot.bareRoot, homeLandingPending, flushLatestLocation, locationState, store, writeLocationToHistory, onHistory])

  useGlobalShortcuts(store)
  useSseEvents({ store, authenticated, logout, unreadSync })

  return (
    <>
      {boot.needsHomeLanding ? <HomeLandingWatcher store={store} bareRoot={boot.bareRoot} /> : null}
      <HighlightedEntryWatcher store={store} />
    </>
  )
}

export function HelmxStoreProvider({ children, escAbortWindowMs, uiState }: { children: React.ReactNode; escAbortWindowMs?: number; uiState?: HelmxUi.UiStateStore }) {
  const [initial] = useState(() => ({ boot: readBootLocation(), escAbortWindowMs, uiState }))
  const [store, setStore] = useState<HelmxExternalStore | null>(null)
  const lifetimeRef = useRef<{ store: HelmxExternalStore; mounted: boolean } | null>(null)

  HelmxUi.useIsomorphicLayoutEffect(() => {
    // Construction attaches subscriptions, so only create a store for a committed provider.
    const lifetime = lifetimeRef.current ??= {
      store: new HelmxExternalStore(initial.boot.location, {
        needsHomeLanding: initial.boot.needsHomeLanding,
        escAbortWindowMs: initial.escAbortWindowMs,
        uiState: initial.uiState,
      }),
      mounted: false,
    }
    lifetime.mounted = true
    setStore(lifetime.store)
    return () => {
      lifetime.mounted = false
      // StrictMode reattaches this provider before the microtask. Real unmount disposes once.
      queueMicrotask(() => {
        if (lifetime.mounted || lifetimeRef.current !== lifetime) return
        lifetimeRef.current = null
        lifetime.store.dispose()
      })
    }
  }, [initial])

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>
    Object.assign(w, {
      __helmx_shared_react: React, __helmx_shared_react_dom: ReactDom, __helmx_shared_react_dom_client: ReactDomClient,
      __helmx_shared_react_jsx_runtime: ReactJsxRuntime, __helmx_shared_ui: HelmxUi, __helmx_shared_plugin_client: HelmxPluginClient,
    })
    return () => {
      for (const k of ['__helmx_shared_react', '__helmx_shared_react_dom', '__helmx_shared_react_dom_client', '__helmx_shared_react_jsx_runtime', '__helmx_shared_lucide_react', '__helmx_shared_ui', '__helmx_shared_plugin_client']) delete w[k]
    }
  }, [])

  const [previewHistory, setPreviewHistory] = useState(() => {
    const history = readPreviewHistory()
    return { ...history, end: history.depth }
  })
  const onHistory = useCallback((pushed: boolean) => {
    const history = readPreviewHistory()
    setPreviewHistory((previous) => {
      const sameChain = !pushed && (history.depth === 0 || history.chain === previous.chain)
      const chain = sameChain ? previous.chain : history.chain
      const end = sameChain ? Math.max(previous.end, history.depth) : history.depth
      return previous.depth === history.depth && previous.end === end && previous.back === history.back && previous.chain === chain
        ? previous : { ...history, end, chain }
    })
  }, [])
  const controls = React.useMemo(() => ({
    back: previewHistory.back ? () => window.history.back() : undefined,
    forward: previewHistory.depth > 0 && previewHistory.end > previewHistory.depth ? () => window.history.forward() : undefined,
  }), [previewHistory])
  if (store === null) return null
  return (
    <HelmxExternalStoreContext.Provider value={store}>
      <HelmxUi.UiStateProvider store={store.uiState}>
        <HelmxStoreEffects store={store} boot={initial.boot} onHistory={onHistory} />
        <PreviewHistoryContext value={controls}><PluginClientHostBridge store={store}>{children}</PluginClientHostBridge></PreviewHistoryContext>
      </HelmxUi.UiStateProvider>
    </HelmxExternalStoreContext.Provider>
  )
}
