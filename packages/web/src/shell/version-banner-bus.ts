/**
 * Shared version-banner external bus (pure `.ts` module, Fast Refresh safe):
 *
 * Isolates draft/focus/version subscriptions inside `VersionWatcherMount` so
 * `HelmxShellInner` never re-renders on draft changes, while letting both
 * `VersionBannerSlot` and `HubUpdateCard` observe `updateAvailable`, trigger
 * an immediate version probe, or execute the same WebView-safe reload action.
 */
import { createContext, useCallback, useContext, useSyncExternalStore } from 'react'
import { buildVersionReloadUrl, type VersionDeferReason } from './version-watch-model.js'

export interface VersionBannerSnapshot {
  updateAvailable: boolean
  deferReason: VersionDeferReason
  reloadNow: () => void
}

export interface VersionBannerBus {
  getSnapshot: () => VersionBannerSnapshot
  subscribe: (listener: () => void) => () => void
  publish: (next: VersionBannerSnapshot) => void
  probeNowRef: { current: (() => void) | null }
  clearPreloadErrorRef: { current: (() => void) | null }
}

/** Single-path WebView-safe reload helper used when no watcher instance has bound a custom reload yet. */
export function issueFallbackVersionReload(): void {
  if (typeof window === 'undefined') return
  const nonce = `${Date.now().toString(36)}-1`
  window.location.replace(buildVersionReloadUrl(window.location, nonce))
}

export const DEFAULT_VERSION_BANNER_SNAPSHOT: VersionBannerSnapshot = {
  updateAvailable: false,
  deferReason: null,
  reloadNow: issueFallbackVersionReload,
}

export const VersionBannerContext = createContext<VersionBannerBus | null>(null)

export function createVersionBannerBus(): VersionBannerBus {
  let snapshot = DEFAULT_VERSION_BANNER_SNAPSHOT
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish: (next) => {
      if (
        snapshot.updateAvailable === next.updateAvailable &&
        snapshot.deferReason === next.deferReason &&
        snapshot.reloadNow === next.reloadNow
      ) {
        return
      }
      snapshot = next
      for (const listener of listeners) listener()
    },
    probeNowRef: { current: null },
    clearPreloadErrorRef: { current: null },
  }
}

export interface VersionBannerView extends VersionBannerSnapshot {
  probeNow: () => void
}

export function useVersionBanner(): VersionBannerView {
  const bus = useContext(VersionBannerContext)
  const subscribe = useCallback(
    (listener: () => void) => (bus !== null ? bus.subscribe(listener) : () => {}),
    [bus],
  )
  const getSnapshot = useCallback(
    () => (bus !== null ? bus.getSnapshot() : DEFAULT_VERSION_BANNER_SNAPSHOT),
    [bus],
  )
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const probeNow = useCallback(() => {
    bus?.probeNowRef.current?.()
  }, [bus])
  return { ...snap, probeNow }
}
