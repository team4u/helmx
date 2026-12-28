import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { usePersistedState, useUiStateScope, useUiStateStore } from './ui-state-context.js'

const useViewportEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
const SAVE_DELAY_MS = 200

export interface ReadingPositionOptions<T> {
  scopeKey: string
  storageKey?: string
  scroller: RefObject<HTMLElement | null>
  active: boolean
  ready: boolean
  /** A navigation request or an in-memory viewport has priority during the initial open. */
  skipRestore?: boolean | string | number
  /** Preserve the visible content across layout and document changes. */
  maintain?: { content: RefObject<HTMLElement | null>; revision?: unknown }
  canSave?: () => boolean
  parse: (raw: unknown) => T | undefined
  /** Return null for the default position, or undefined if it cannot be measured. */
  capture: (scroller: HTMLElement) => T | null | undefined
  /** Return false while waiting for the target to be rendered. */
  restore: (scroller: HTMLElement, position: T, reason: 'open' | 'layout') => boolean | void
}

interface Viewport<T> {
  element: HTMLElement
  address: string
  position: T | null | undefined
  layout: string
  revision: unknown
  hidden: boolean
}

const measureLayout = (el: HTMLElement): string => `${el.clientWidth}:${el.clientHeight}:${el.scrollHeight}`

export function useReadingPosition<T>(options: ReadingPositionOptions<T>) {
  const { scopeKey, storageKey = 'reading-position', scroller, active, skipRestore, parse, maintain } = options
  const store = useUiStateStore()
  const { owner } = useUiStateScope()
  const [stored, setStored, clear] = usePersistedState<T | null>(storageKey, null, { scopeKey, parse })
  const address = JSON.stringify([owner, storageKey, scopeKey])
  const [cycle, setCycle] = useState(() => ({ address, position: stored, persist: false }))
  if (cycle.address !== address) setCycle({ address, position: stored, persist: false })
  const position = cycle.address === address ? cycle.position : stored
  const pending = active && !skipRestore ? position : null
  const optionsRef = useRef(options)
  optionsRef.current = options
  const pendingRef = useRef(position)
  pendingRef.current = position
  const opened = useRef<string | undefined>(undefined)
  const viewport = useRef<Viewport<T> | undefined>(undefined)
  const ignoredTop = useRef<number | undefined>(undefined)
  const lastSkip = useRef<ReadingPositionOptions<T>['skipRestore']>(undefined)
  const waitForInput = useRef(false)
  const inputUntil = useRef(0)
  const discardQueuedSave = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => {
    opened.current = address
    if (pendingRef.current === null) return
    pendingRef.current = null
    setCycle((current) => current.address === address ? { address, position: null, persist: false } : current)
  }, [address])
  const beginNavigation = useCallback(() => {
    cancel()
    discardQueuedSave.current?.()
    viewport.current = undefined
    ignoredTop.current = undefined
    waitForInput.current = false
    inputUntil.current = 0
  }, [cancel])
  const clearPosition = useCallback(() => { beginNavigation(); clear() }, [beginNavigation, clear])
  const restoreTo = useCallback((position: T, persist = false) => {
    beginNavigation()
    pendingRef.current = position
    setCycle({ address, position, persist })
  }, [address, beginNavigation])
  const remember = useCallback((snapshot: T | null | undefined) => {
    if (snapshot === null) clear()
    else if (snapshot !== undefined) setStored(snapshot)
  }, [clear, setStored])
  const savePosition = useCallback((snapshot: T | null) => {
    const current = optionsRef.current
    if (current.ready && current.active && current.canSave?.() !== false) remember(snapshot)
  }, [remember])

  const syncViewport = (): boolean => {
    const element = scroller.current
    if (!active || !optionsRef.current.ready || !element?.clientHeight) return false
    // A departing instance can flush a newer position during the same commit.
    const target = opened.current !== address && store ? store.get({ owner, key: storageKey, scopeKey }, null, { parse }) : pendingRef.current
    const previous = viewport.current
    const layout = maintain ? measureLayout(element) : ''
    const same = previous?.element === element && previous.address === address
    const moved = same && (previous.hidden || previous.layout !== layout || previous.revision !== maintain?.revision)
    let restored = false
    if (target !== null) {
      pendingRef.current = target
      if (optionsRef.current.restore(element, target, 'open') === false) {
        if (target !== position) setCycle({ address, position: target, persist: cycle.persist })
        return true
      }
      if (cycle.persist && optionsRef.current.canSave?.() !== false) remember(optionsRef.current.capture(element))
      cancel()
      restored = true
    } else {
      if (pendingRef.current !== null || opened.current !== address) cancel()
      if (!maintain || (same && !moved)) return false
      if (moved && previous.position != null && !waitForInput.current && Date.now() >= inputUntil.current) {
        restored = optionsRef.current.restore(element, previous.position, 'layout') !== false
      }
    }
    if (restored) ignoredTop.current = element.scrollTop
    if (maintain) viewport.current = { element, address, layout, revision: maintain.revision, position: optionsRef.current.capture(element), hidden: false }
    return restored
  }
  const sync = useRef(syncViewport)
  sync.current = syncViewport
  useViewportEffect(() => {
    if (!maintain) viewport.current = undefined
    if (lastSkip.current !== skipRestore) {
      lastSkip.current = skipRestore
      if (skipRestore) { beginNavigation(); waitForInput.current = true }
    }
    if (skipRestore && pendingRef.current !== null) cancel()
    sync.current()
  })

  useViewportEffect(() => {
    const element = scroller.current
    if (!active || !element) return
    const canSave = optionsRef.current.canSave
    const doc = element.ownerDocument
    const win = doc.defaultView
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastMeasured: T | null | undefined
    const discard = (): void => {
      clearTimeout(timer)
      timer = undefined
      lastMeasured = undefined
    }
    discardQueuedSave.current = discard
    const measure = () => element.isConnected && element.clientHeight > 0 ? optionsRef.current.capture(element) : undefined
    const save = (): void => {
      if (timer === undefined) return
      if (canSave?.() === false) { discard(); return }
      const sameScope = optionsRef.current.scopeKey === scopeKey && (optionsRef.current.storageKey ?? 'reading-position') === storageKey
      const measurable = sameScope && optionsRef.current.ready && element.isConnected && element.clientHeight > 0
      const snapshot = !maintain && measurable ? measure() : lastMeasured
      discard()
      remember(snapshot)
    }
    const onScroll = (event: Event): void => {
      if (!optionsRef.current.ready || pendingRef.current !== null || (maintain && sync.current()) ||
          (event.target === element && ignoredTop.current === element.scrollTop)) return
      ignoredTop.current = undefined
      if (maintain) {
        const snapshot = measure()
        if (snapshot === undefined) return
        viewport.current = { address, element, position: snapshot, layout: measureLayout(element), revision: optionsRef.current.maintain?.revision, hidden: false }
        if (!waitForInput.current) lastMeasured = snapshot
      }
      if (waitForInput.current) return
      if (!maintain && timer === undefined) lastMeasured = measure()
      clearTimeout(timer)
      timer = setTimeout(save, SAVE_DELAY_MS)
    }
    const onUserInput = (): void => {
      waitForInput.current = false
      ignoredTop.current = undefined
      inputUntil.current = Date.now() + SAVE_DELAY_MS
      cancel()
    }
    const onKeyDown = (event: KeyboardEvent): void => { if (SCROLL_KEYS.has(event.key)) onUserInput() }
    const onVisibility = (): void => { if (doc.visibilityState === 'hidden') save() }
    const overflowAnchor = element.style.overflowAnchor
    if (maintain) element.style.overflowAnchor = 'none'
    const observer = maintain && typeof ResizeObserver === 'function' ? new ResizeObserver(() => { sync.current() }) : undefined
    observer?.observe(element)
    if (maintain?.content.current && maintain.content.current !== element) observer?.observe(maintain.content.current)
    element.addEventListener('scroll', onScroll, { passive: true, capture: Boolean(maintain) })
    element.addEventListener('wheel', onUserInput, { passive: true })
    element.addEventListener('pointerdown', onUserInput, { passive: true })
    element.addEventListener('touchmove', onUserInput, { passive: true })
    element.addEventListener('keydown', onKeyDown)
    win?.addEventListener('pagehide', save)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      save()
      observer?.disconnect()
      if (maintain) element.style.overflowAnchor = overflowAnchor
      if (viewport.current?.address === address) viewport.current.hidden = true
      element.removeEventListener('scroll', onScroll, Boolean(maintain))
      element.removeEventListener('wheel', onUserInput)
      element.removeEventListener('pointerdown', onUserInput)
      element.removeEventListener('touchmove', onUserInput)
      element.removeEventListener('keydown', onKeyDown)
      win?.removeEventListener('pagehide', save)
      doc.removeEventListener('visibilitychange', onVisibility)
      if (discardQueuedSave.current === discard) discardQueuedSave.current = undefined
      ignoredTop.current = undefined
      inputUntil.current = 0
    }
  }, [active, scroller, address, scopeKey, storageKey, maintain?.content, maintain ? options.ready : false, remember, cancel])

  const isPending = useCallback(() => pendingRef.current !== null && optionsRef.current.active && !optionsRef.current.skipRestore, [])
  return { pending, cancel, beginNavigation, clear: clearPosition, restoreTo, isPending, savePosition }
}
