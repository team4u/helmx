/**
 * 视口媒体查询 Hook（matchMedia 驱动，SSR 与测试环境安全降级为 false）。
 * 供侧栏区分移动抽屉与桌面常驻形态、Composer 窄屏占位符等响应式渲染语义；不承担业务判定。
 * 订阅回调提升至模块级并按断点缓存，避免每次组件重渲染重复解绑/重绑 MediaQueryList 监听器。
 */
import { useSyncExternalStore } from 'react'
import { COMPACT_MOBILE_MAX_WIDTH, isCompactMobileViewport, SPLIT_NARROW_MAX_WIDTH } from './types.js'

const NOOP_UNSUBSCRIBE = (): void => {}
const SERVER_FALSE = (): boolean => false

function subscribeMediaQuery(query: string, listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return NOOP_UNSUBSCRIBE
  const mql = window.matchMedia(query)
  mql.addEventListener('change', listener)
  return () => mql.removeEventListener('change', listener)
}

const COMPACT_MOBILE_QUERY = `(max-width: ${COMPACT_MOBILE_MAX_WIDTH}px)`

function subscribeCompactMobileViewport(listener: () => void): () => void {
  return subscribeMediaQuery(COMPACT_MOBILE_QUERY, listener)
}

interface MediaQueryStore {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => boolean
}

const mediaStoreCache = new Map<string, MediaQueryStore>()

function getMediaQueryStore(query: string): MediaQueryStore {
  let entry = mediaStoreCache.get(query)
  if (entry === undefined) {
    entry = {
      subscribe: (listener: () => void) => subscribeMediaQuery(query, listener),
      getSnapshot: () =>
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
          ? window.matchMedia(query).matches
          : false,
    }
    mediaStoreCache.set(query, entry)
  }
  return entry
}

/** 当前是否移动端视口（移动抽屉形态语义的总开关；与 isCompactMobileViewport 同口径）。 */
export function useIsMobileViewport(): boolean {
  return useSyncExternalStore(
    subscribeCompactMobileViewport,
    isCompactMobileViewport,
    isCompactMobileViewport,
  )
}

export function useMediaQuery(query: string): boolean {
  const store = getMediaQueryStore(query)
  return useSyncExternalStore(store.subscribe, store.getSnapshot, SERVER_FALSE)
}

export function useMaxWidthMediaQuery(maxWidth: number): boolean {
  return useMediaQuery(`(max-width: ${maxWidth}px)`)
}

export function useMinWidthMediaQuery(minWidth: number): boolean {
  return useMediaQuery(`(min-width: ${minWidth}px)`)
}

export function useHideKeyboardHints(): boolean {
  const narrow = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const touch = useMediaQuery('(pointer: coarse)')
  return narrow || touch
}
