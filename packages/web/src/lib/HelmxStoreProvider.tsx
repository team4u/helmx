import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as HelmxPluginClient from '@helmx/plugin-client'
import * as HelmxUi from '@helmx/ui'
import { clearOmniboxQueryHistory } from '../omnibox/query-history.js'
import { registerBrowserNotificationNavigator } from './browser-notification.js'
import { HelmxExternalStore, type StoreBootLocation } from './helmx-store.js'
import { PluginClientHostBridge } from './plugin-host-bridge.js'
import { collectRightStageConversationIds } from './right-stage-model.js'
import {
  HelmxExternalStoreContext, useActiveModal, useAuthenticated, useConversationDetail, useHighlightedEntry,
  useLocationState, useLocationTargets, useProfilesSlice, useRightStage, useSseConnected,
  useThemePreferencesState,
} from './store-context.js'
import { applyDocumentLocale } from './theme-preferences.js'
import { modalConversationId } from './types.js'
import { formatLocationHash, isSameLocationState, parseLocationHash, readBootLocation, shouldPushLocationHistory, SYMMETRIC_BACK_FALLBACK_MS, type WorkspaceLocationState } from './url-hash-model.js'
import { useGlobalShortcuts } from './use-global-shortcuts.js'
import { useSseEvents } from './use-sse-events.js'
import { useUnreadSync } from './use-unread-sync.js'

const HELMX_PREV_HASH_KEY = '__helmxPrevHash'
interface PendingSymmetricBack { expectedHash: string; superseded: boolean; timer: ReturnType<typeof setTimeout> | null }

const readHistoryPrevHash = (): string | null => {
  const s = window.history.state as Record<string, unknown> | null
  return s && typeof s === 'object' && typeof s[HELMX_PREV_HASH_KEY] === 'string' ? (s[HELMX_PREV_HASH_KEY] as string) : null
}

function HomeLandingWatcher({ store }: { store: HelmxExternalStore }) {
  const pendingRef = useRef(true)
  const authenticated = useAuthenticated()
  const { profilesLoaded } = useProfilesSlice()
  const sseConnected = useSseConnected()
  useEffect(() => {
    if (!pendingRef.current || !authenticated || !profilesLoaded || !sseConnected) return
    pendingRef.current = false
    store.settleHomeLanding()
  }, [authenticated, profilesLoaded, sseConnected, store])
  return null
}

function HighlightedEntryActiveWatcher({ store, conversationId, highlightedEntry }: { store: HelmxExternalStore; conversationId: number; highlightedEntry: { conversationId: number; entryId: number } }) {
  const detail = useConversationDetail(conversationId)
  useEffect(() => { store.navActions.stepHighlightedEntry() }, [store, highlightedEntry, detail])
  return null
}

function HighlightedEntryWatcher({ store }: { store: HelmxExternalStore }) {
  const highlightedEntry = useHighlightedEntry()
  return highlightedEntry ? <HighlightedEntryActiveWatcher store={store} conversationId={highlightedEntry.conversationId} highlightedEntry={highlightedEntry} /> : null
}

function HelmxStoreEffects({ store, boot }: { store: HelmxExternalStore; boot: StoreBootLocation }) {
  const authenticated = useAuthenticated()
  const { primaryTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const locationState = useLocationState()
  const { locale, localePreference } = useThemePreferencesState()

  useEffect(() => { applyDocumentLocale(locale) }, [locale])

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
  const writeLocationToHistory = useCallback((from: WorkspaceLocationState, next: WorkspaceLocationState, allowBack: boolean): string | null => {
    const nextHash = formatLocationHash(next)
    const override = store.pendingHistoryMode
    if (override === 'push' || (override === null && shouldPushLocationHistory(from, next))) {
      window.history.pushState({ [HELMX_PREV_HASH_KEY]: window.location.hash }, '', nextHash)
    } else if (allowBack && override === null && readHistoryPrevHash() === nextHash) {
      return nextHash
    } else {
      window.history.replaceState(override === 'replace' ? null : window.history.state, '', nextHash)
    }
    return null
  }, [store])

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
  }, [clearPendingBack, resetUnreadSync, store])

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
      const pending = pendingBackRef.current
      if (pending) {
        if (pending.timer !== null) clearTimeout(pending.timer)
        pendingBackRef.current = null
        if (pending.superseded) { flushLatestLocation(); return }
        if (window.location.hash === pending.expectedHash) return
      }
      const parsed = parseLocationHash(window.location.hash)
      if (!isSameLocationState(parsed, store.lastSyncedLocation)) {
        store.navActions.applyExternalLocation(parsed)
        // A navigation redirected to the already-visible editor has no location change effect.
        if (store.pendingHistoryMode === 'replace') flushLatestLocation()
      }
    }
    window.addEventListener('hashchange', applyUrl)
    window.addEventListener('popstate', applyUrl)
    return () => { window.removeEventListener('hashchange', applyUrl); window.removeEventListener('popstate', applyUrl) }
  }, [flushLatestLocation, store])

  useEffect(() => {
    if (!authenticated) return
    const nextHash = formatLocationHash(locationState)
    if (pendingBackRef.current) { pendingBackRef.current.superseded = true; return }
    if (nextHash === window.location.hash) { store.lastSyncedLocation = locationState; store.pendingHistoryMode = null; return }
    const backHash = writeLocationToHistory(store.lastSyncedLocation, locationState, true)
    store.pendingHistoryMode = null
    store.lastSyncedLocation = locationState
    if (backHash !== null) {
      const pending: PendingSymmetricBack = { expectedHash: backHash, superseded: false, timer: null }
      pendingBackRef.current = pending
      pending.timer = setTimeout(() => {
        if (pendingBackRef.current !== pending) return
        pendingBackRef.current = null
        flushLatestLocation()
      }, SYMMETRIC_BACK_FALLBACK_MS)
      window.history.back()
    }
  }, [authenticated, flushLatestLocation, locationState, store, writeLocationToHistory])

  useGlobalShortcuts(store)
  useSseEvents({ store, authenticated, logout, unreadSync })

  return (
    <>
      {boot.needsHomeLanding ? <HomeLandingWatcher store={store} /> : null}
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

  if (store === null) return null
  return (
    <HelmxExternalStoreContext.Provider value={store}>
      <HelmxUi.UiStateProvider store={store.uiState}>
        <HelmxStoreEffects store={store} boot={initial.boot} />
        <PluginClientHostBridge store={store}>{children}</PluginClientHostBridge>
      </HelmxUi.UiStateProvider>
    </HelmxExternalStoreContext.Provider>
  )
}
