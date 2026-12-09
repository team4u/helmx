import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import * as ReactDom from 'react-dom'
import * as ReactDomClient from 'react-dom/client'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as HelmxPluginClient from '@helmx/plugin-client'
import * as HelmxUi from '@helmx/ui'
import { clearOmniboxQueryHistory } from '../omnibox/query-history.js'
import { collectRightStageConversationIds } from './right-stage-model.js'
import { HelmxExternalStore, type StoreBootLocation } from './helmx-store.js'
import { PluginClientHostBridge } from './plugin-host-bridge.js'
import {
  HelmxExternalStoreContext,
  useActiveModal,
  useAuthenticated,
  useConversationDetail,
  useHighlightedEntry,
  useLoadError,
  useLocationState,
  useLocationTargets,
  useProfilesSlice,
  useRightStage,
  useSseConnected,
  useThemePreferencesState,
} from './store-context.js'
import { registerBrowserNotificationNavigator } from './browser-notification.js'
import { applyDocumentLocale } from './theme-preferences.js'
import { modalConversationId } from './types.js'
import { formatLocationHash, SYMMETRIC_BACK_FALLBACK_MS, isSameLocationState, parseLocationHash, readBootLocation, shouldPushLocationHistory, type WorkspaceLocationState } from './url-hash-model.js'
import { useGlobalShortcuts } from './use-global-shortcuts.js'
import { useSseEvents } from './use-sse-events.js'
import { useUnreadSync } from './use-unread-sync.js'

const HELMX_PREV_HASH_KEY = '__helmxPrevHash'

interface PendingSymmetricBack {
  expectedHash: string
  superseded: boolean
  timer: ReturnType<typeof setTimeout> | null
}

function readHistoryPrevHash(): string | null {
  const state = window.history.state as Record<string, unknown> | null
  if (state !== null && typeof state === 'object' && typeof state[HELMX_PREV_HASH_KEY] === 'string') {
    return state[HELMX_PREV_HASH_KEY]
  }
  return null
}

function makeHistoryState(prevHash: string): Record<string, string> {
  return { [HELMX_PREV_HASH_KEY]: prevHash }
}

function HomeLandingWatcher({ store }: { store: HelmxExternalStore }) {
  const pendingRef = useRef(true)
  const authenticated = useAuthenticated()
  const { profilesLoaded } = useProfilesSlice()
  const sseConnected = useSseConnected()

  useEffect(() => {
    if (!pendingRef.current) return
    if (!authenticated || !profilesLoaded || !sseConnected) return
    pendingRef.current = false
    store.settleHomeLanding()
  }, [authenticated, profilesLoaded, sseConnected, store])

  return null
}

function HighlightedEntryActiveWatcher({
  store,
  conversationId,
  highlightedEntry,
}: {
  store: HelmxExternalStore
  conversationId: number
  highlightedEntry: { conversationId: number; entryId: string }
}) {
  const detail = useConversationDetail(conversationId)
  const historyError = useLoadError(`history:${conversationId}`)

  useEffect(() => {
    store.navActions.stepHighlightedEntry()
  }, [store, highlightedEntry, detail, historyError])

  return null
}

function HighlightedEntryWatcher({ store }: { store: HelmxExternalStore }) {
  const highlightedEntry = useHighlightedEntry()
  if (highlightedEntry === null) return null
  return (
    <HighlightedEntryActiveWatcher
      store={store}
      conversationId={highlightedEntry.conversationId}
      highlightedEntry={highlightedEntry}
    />
  )
}

function HelmxStoreEffects({ store, boot }: { store: HelmxExternalStore; boot: StoreBootLocation }) {
  const authenticated = useAuthenticated()
  const { primaryTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const activeModal = useActiveModal()
  const locationState = useLocationState()
  const { locale, localePreference } = useThemePreferencesState()

  useEffect(() => {
    applyDocumentLocale(locale)
  }, [locale])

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

  useEffect(() => {
    if (authenticated) void store.actions.refreshAssets()
  }, [authenticated, store])

  useEffect(() => {
    const nextVisible = new Set<number>()
    if (primaryTarget.kind === 'conversation') nextVisible.add(primaryTarget.conversationId)
    if (rightOpen) {
      for (const id of collectRightStageConversationIds(rightStage)) nextVisible.add(id)
    }
    const modalConvId = modalConversationId(activeModal)
    if (modalConvId !== undefined) nextVisible.add(modalConvId)
    store.requests.syncVisibleConversations(nextVisible)
  }, [primaryTarget, rightOpen, rightStage, activeModal, store])

  const unreadSync = useUnreadSync({
    store,
    authenticated,
    primaryTarget,
    rightOpen,
    rightStage,
    activeModal,
  })
  const { resetUnreadSync } = unreadSync

  useEffect(() => {
    void store.checkAuth()
    return () => store.dispose()
  }, [store])

  const pendingSymmetricBackRef = useRef<PendingSymmetricBack | null>(null)

  /**
   * Write `next` to the address bar honouring `store.pendingHistoryMode` (`push` / `replace` / decide by
   * `shouldPushLocationHistory`). When `allowSymmetricBack` and the hash equals the browser's previous
   * entry, nothing is written and that hash is returned so the caller can `history.back()` instead.
   */
  const writeLocationToHistory = useCallback(
    (from: WorkspaceLocationState, next: WorkspaceLocationState, allowSymmetricBack: boolean): string | null => {
      const nextHash = formatLocationHash(next)
      const override = store.pendingHistoryMode
      if (override === 'push' || (override === null && shouldPushLocationHistory(from, next))) {
        window.history.pushState(makeHistoryState(window.location.hash), '', nextHash)
      } else if (allowSymmetricBack && override === null && readHistoryPrevHash() === nextHash) {
        return nextHash
      } else {
        window.history.replaceState(override === 'replace' ? null : window.history.state, '', nextHash)
      }
      return null
    },
    [store],
  )

  const clearPendingSymmetricBack = useCallback(() => {
    const pending = pendingSymmetricBackRef.current
    if (pending !== null) {
      if (pending.timer !== null) clearTimeout(pending.timer)
      pendingSymmetricBackRef.current = null
    }
  }, [])

  const flushLatestLocationToHistory = useCallback(() => {
    const latest = store.getLocationState()
    if (window.location.hash !== formatLocationHash(latest)) {
      // A pending symmetric back already missed its window: never arm another one, just write.
      writeLocationToHistory(parseLocationHash(window.location.hash), latest, false)
    }
    store.pendingHistoryMode = null
    store.lastSyncedLocation = latest
  }, [store, writeLocationToHistory])

  useEffect(() => clearPendingSymmetricBack, [clearPendingSymmetricBack])

  const logout = useCallback(() => {
    clearPendingSymmetricBack()
    clearOmniboxQueryHistory()
    store.prepareLogoutHistoryReset()
    resetUnreadSync()
    // Resets the address bar to the default deep link (replaceState keeps the
    // history stack clean); writes stay disabled while unauthenticated to avoid
    // clobbering a user-pasted deep link.
    window.history.replaceState(null, '', '#/settings/profiles')
    store.finishLogoutStateReset()
  }, [clearPendingSymmetricBack, resetUnreadSync, store])

  useEffect(() => {
    window.addEventListener('helmx:unauthorized', logout)
    return () => window.removeEventListener('helmx:unauthorized', logout)
  }, [logout])

  useEffect(() => {
    return registerBrowserNotificationNavigator((url) => {
      if (!url.startsWith('/#')) return
      const parsed = parseLocationHash(url.slice(1))
      if (isSameLocationState(parsed, store.lastSyncedLocation)) return
      clearPendingSymmetricBack()
      store.navActions.applyExternalLocation(parsed)
    })
  }, [clearPendingSymmetricBack, store])

  useEffect(() => {
    const applyUrlLocation = () => {
      const pending = pendingSymmetricBackRef.current
      if (pending !== null) {
        if (pending.timer !== null) clearTimeout(pending.timer)
        pendingSymmetricBackRef.current = null
        if (pending.superseded) {
          flushLatestLocationToHistory()
          return
        }
        if (window.location.hash === pending.expectedHash) return
      }
      const parsed = parseLocationHash(window.location.hash)
      if (isSameLocationState(parsed, store.lastSyncedLocation)) return
      store.navActions.applyExternalLocation(parsed)
    }
    window.addEventListener('hashchange', applyUrlLocation)
    window.addEventListener('popstate', applyUrlLocation)
    return () => {
      window.removeEventListener('hashchange', applyUrlLocation)
      window.removeEventListener('popstate', applyUrlLocation)
    }
  }, [flushLatestLocationToHistory, store])

  useEffect(() => {
    if (!authenticated) return
    const nextHash = formatLocationHash(locationState)
    if (pendingSymmetricBackRef.current !== null) {
      pendingSymmetricBackRef.current.superseded = true
      return
    }
    if (nextHash === window.location.hash) {
      store.lastSyncedLocation = locationState
      store.pendingHistoryMode = null
      return
    }
    const symmetricBackHash = writeLocationToHistory(store.lastSyncedLocation, locationState, true)
    store.pendingHistoryMode = null
    store.lastSyncedLocation = locationState
    if (symmetricBackHash !== null) {
      const pending: PendingSymmetricBack = {
        expectedHash: symmetricBackHash,
        superseded: false,
        timer: null,
      }
      pendingSymmetricBackRef.current = pending
      pending.timer = setTimeout(() => {
        if (pendingSymmetricBackRef.current !== pending) return
        pendingSymmetricBackRef.current = null
        flushLatestLocationToHistory()
      }, SYMMETRIC_BACK_FALLBACK_MS)
      window.history.back()
    }
  }, [authenticated, flushLatestLocationToHistory, locationState, store, writeLocationToHistory])

  useGlobalShortcuts(store)

  useSseEvents({
    store,
    authenticated,
    logout,
    unreadSync,
  })

  return (
    <>
      {boot.needsHomeLanding ? <HomeLandingWatcher store={store} /> : null}
      <HighlightedEntryWatcher store={store} />
    </>
  )
}

export function HelmxStoreProvider({
  children,
  escAbortWindowMs,
  uiState,
}: {
  children: React.ReactNode
  escAbortWindowMs?: number
  uiState?: HelmxUi.UiStateStore
}) {
  const [boot] = useState<StoreBootLocation>(readBootLocation)

  const [store] = useState(
    () =>
      new HelmxExternalStore(boot.location, {
        needsHomeLanding: boot.needsHomeLanding,
        ...(escAbortWindowMs !== undefined ? { escAbortWindowMs } : {}),
        ...(uiState !== undefined ? { uiState } : {}),
      }),
  )

  useEffect(() => {
    const w = window as unknown as Record<string, unknown>
    w.__helmx_shared_react = React
    w.__helmx_shared_react_dom = ReactDom
    w.__helmx_shared_react_dom_client = ReactDomClient
    w.__helmx_shared_react_jsx_runtime = ReactJsxRuntime
    w.__helmx_shared_ui = HelmxUi
    w.__helmx_shared_plugin_client = HelmxPluginClient
    return () => {
      delete w.__helmx_shared_react
      delete w.__helmx_shared_react_dom
      delete w.__helmx_shared_react_dom_client
      delete w.__helmx_shared_react_jsx_runtime
      delete w.__helmx_shared_lucide_react
      delete w.__helmx_shared_ui
      delete w.__helmx_shared_plugin_client
    }
  }, [])

  return (
    <HelmxExternalStoreContext.Provider value={store}>
      <HelmxUi.UiStateProvider store={store.uiState}>
        <HelmxStoreEffects store={store} boot={boot} />
        <PluginClientHostBridge store={store}>{children}</PluginClientHostBridge>
      </HelmxUi.UiStateProvider>
    </HelmxExternalStoreContext.Provider>
  )
}
