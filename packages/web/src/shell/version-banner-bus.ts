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

export interface VersionBannerView extends VersionBannerSnapshot {
  probeNow: () => void
}

export function issueFallbackVersionReload(): void {
  if (typeof window !== 'undefined') {
    window.location.replace(buildVersionReloadUrl(window.location, `${Date.now().toString(36)}-1`))
  }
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
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    publish: (next) => {
      if (snapshot.updateAvailable === next.updateAvailable && snapshot.deferReason === next.deferReason && snapshot.reloadNow === next.reloadNow) return
      snapshot = next
      for (const fn of listeners) fn()
    },
    probeNowRef: { current: null },
    clearPreloadErrorRef: { current: null },
  }
}

export function useVersionBanner(): VersionBannerView {
  const bus = useContext(VersionBannerContext)
  const subscribe = useCallback((fn: () => void) => (bus ? bus.subscribe(fn) : () => {}), [bus])
  const getSnapshot = useCallback(() => (bus ? bus.getSnapshot() : DEFAULT_VERSION_BANNER_SNAPSHOT), [bus])
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const probeNow = useCallback(() => { bus?.probeNowRef.current?.() }, [bus])
  return { ...snap, probeNow }
}
