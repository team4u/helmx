import { useSyncExternalStore } from 'react'
import { COMPACT_MOBILE_MAX_WIDTH, isCompactMobileViewport, SPLIT_NARROW_MAX_WIDTH } from './types.js'

const NOOP = () => {}
const SERVER_FALSE = () => false

export function subscribeMediaQuery(query: string, listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return NOOP
  const mql = window.matchMedia(query)
  mql.addEventListener('change', listener)
  return () => mql.removeEventListener('change', listener)
}

const COMPACT_MOBILE_QUERY = `(max-width: ${COMPACT_MOBILE_MAX_WIDTH}px)`
const subscribeMobile = (fn: () => void) => subscribeMediaQuery(COMPACT_MOBILE_QUERY, fn)

const mediaCache = new Map<string, { subscribe: (fn: () => void) => () => void; getSnapshot: () => boolean }>()
function getMediaStore(query: string) {
  let entry = mediaCache.get(query)
  if (!entry) {
    entry = {
      subscribe: (fn) => subscribeMediaQuery(query, fn),
      getSnapshot: () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false),
    }
    mediaCache.set(query, entry)
  }
  return entry
}

export const useIsMobileViewport = (): boolean => useSyncExternalStore(subscribeMobile, isCompactMobileViewport, isCompactMobileViewport)
export function useMediaQuery(query: string): boolean {
  const store = getMediaStore(query)
  return useSyncExternalStore(store.subscribe, store.getSnapshot, SERVER_FALSE)
}
export const useMaxWidthMediaQuery = (maxWidth: number): boolean => useMediaQuery(`(max-width: ${maxWidth}px)`)
export const useMinWidthMediaQuery = (minWidth: number): boolean => useMediaQuery(`(min-width: ${minWidth}px)`)
export function useHideKeyboardHints(): boolean {
  const narrow = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const touch = useMediaQuery('(pointer: coarse)')
  return narrow || touch
}
