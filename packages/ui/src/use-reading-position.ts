import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { usePersistedState } from './ui-state-context.js'

const useViewportEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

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
  restore: (scroller: HTMLElement, position: T) => boolean | void
}

interface Viewport<T> {
  element: HTMLElement
  scopeKey: string
  position: T | null | undefined
  layout: string
  revision: unknown
  hidden: boolean
}

const measureLayout = (el: HTMLElement): string => `${el.clientWidth}:${el.clientHeight}:${el.scrollHeight}`

export function useReadingPosition<T>(options: ReadingPositionOptions<T>) {
  const { scopeKey, storageKey = 'reading-position', scroller, active, ready, skipRestore, parse, maintain } = options
  const [stored, setStored, clear] = usePersistedState<T | null>(storageKey, null, { scopeKey, parse })
  const address = JSON.stringify([storageKey, scopeKey])
  const [cycle, setCycle] = useState(() => ({ address, position: stored, persist: false }))
  if (cycle.address !== address) setCycle({ address, position: stored, persist: false })
  const position = cycle.address === address ? cycle.position : stored
  const pending = active && !skipRestore ? position : null
  const optionsRef = useRef(options)
  optionsRef.current = options
  const pendingRef = useRef(position)
  pendingRef.current = position
  const viewport = useRef<Viewport<T> | undefined>(undefined)
  const ignoredTop = useRef<number | undefined>(undefined)
  const lastSkip = useRef<ReadingPositionOptions<T>['skipRestore']>(undefined)
  const waitForInput = useRef(false)
  const discardQueuedSave = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => {
    if (pendingRef.current === null) return
    pendingRef.current = null
    setCycle((current) => current.address === address ? { address, position: null, persist: false } : current)
  }, [address])
  const clearPosition = useCallback(() => { cancel(); discardQueuedSave.current?.(); clear() }, [cancel, clear])
  const restoreTo = useCallback((position: T, persist = false) => {
    discardQueuedSave.current?.()
    pendingRef.current = position
    waitForInput.current = false
    setCycle({ address, position, persist })
  }, [address])

  const remember = useCallback((snapshot: T | null | undefined) => {
    if (snapshot === null) clear()
    else if (snapshot !== undefined) setStored(snapshot)
  }, [clear, setStored])

  useViewportEffect(() => {
    if (!maintain) viewport.current = undefined
    if (lastSkip.current !== skipRestore) {
      lastSkip.current = skipRestore
      if (skipRestore) { waitForInput.current = true; discardQueuedSave.current?.() }
    }
    if (skipRestore) { cancel(); return }
    const element = scroller.current
    if (!active || !ready || !element || element.clientHeight === 0) return
    const next = pendingRef.current
    const previous = viewport.current
    const layout = maintain ? measureLayout(element) : ''
    const same = previous?.element === element && previous.scopeKey === address
    const moved = same && (previous.hidden || previous.layout !== layout || previous.revision !== maintain?.revision)
    if (next !== null) {
      if (optionsRef.current.restore(element, next) === false) return
      ignoredTop.current = element.scrollTop
      if (cycle.persist && optionsRef.current.canSave?.() !== false) remember(optionsRef.current.capture(element))
      cancel()
    } else if (maintain && moved && previous.position != null && !waitForInput.current) {
      optionsRef.current.restore(element, previous.position)
      ignoredTop.current = element.scrollTop
    } else if (!maintain || (same && !moved)) return
    if (maintain) viewport.current = { element, scopeKey: address, layout, revision: maintain.revision, position: optionsRef.current.capture(element), hidden: false }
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
    const measure = () => {
      if (!element.isConnected || element.clientHeight === 0) return undefined
      return optionsRef.current.capture(element)
    }
    const save = (): void => {
      if (timer === undefined) return
      if (canSave?.() === false) { discard(); return }
      const sameScope = optionsRef.current.scopeKey === scopeKey && (optionsRef.current.storageKey ?? 'reading-position') === storageKey
      const measurable = sameScope && optionsRef.current.ready && element.isConnected && element.clientHeight > 0
      const snapshot = maintain ? lastMeasured : measurable ? measure() : lastMeasured
      discard()
      remember(snapshot)
    }
    const correctLayout = (): boolean => {
      const current = viewport.current
      if (!maintain || !current || current.element !== element || current.scopeKey !== address ||
          !optionsRef.current.active || !optionsRef.current.ready || element.clientHeight === 0) return false
      const layout = measureLayout(element)
      if (current.layout === layout) return false
      current.layout = layout
      if (current.position != null && !optionsRef.current.skipRestore && pendingRef.current === null && !waitForInput.current) {
        optionsRef.current.restore(element, current.position)
        ignoredTop.current = element.scrollTop
      }
      return true
    }
    const onScroll = (event: Event): void => {
      if (waitForInput.current || !optionsRef.current.ready || pendingRef.current !== null || correctLayout() ||
          (event.target === element && ignoredTop.current === element.scrollTop)) return
      ignoredTop.current = undefined
      if (maintain || timer === undefined) lastMeasured = measure()
      if (maintain && viewport.current?.scopeKey === address) viewport.current.position = lastMeasured
      clearTimeout(timer)
      timer = setTimeout(save, 200)
    }
    const onUserInput = (): void => { waitForInput.current = false; ignoredTop.current = undefined; cancel() }
    const onKeyDown = (event: KeyboardEvent): void => { if (SCROLL_KEYS.has(event.key)) onUserInput() }
    const onVisibility = (): void => { if (doc.visibilityState === 'hidden') save() }
    const overflowAnchor = element.style.overflowAnchor
    if (maintain) element.style.overflowAnchor = 'none'
    const observer = maintain && typeof ResizeObserver === 'function' ? new ResizeObserver(correctLayout) : undefined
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
      if (viewport.current?.scopeKey === address) viewport.current.hidden = true
      element.removeEventListener('scroll', onScroll, Boolean(maintain))
      element.removeEventListener('wheel', onUserInput)
      element.removeEventListener('pointerdown', onUserInput)
      element.removeEventListener('touchmove', onUserInput)
      element.removeEventListener('keydown', onKeyDown)
      win?.removeEventListener('pagehide', save)
      doc.removeEventListener('visibilitychange', onVisibility)
      if (discardQueuedSave.current === discard) discardQueuedSave.current = undefined
      ignoredTop.current = undefined
    }
  }, [active, scroller, address, scopeKey, storageKey, maintain?.content, maintain ? ready : false, remember, cancel])

  const isPending = useCallback(() => pendingRef.current !== null && optionsRef.current.active && !optionsRef.current.skipRestore, [])
  return { pending, cancel, clear: clearPosition, restoreTo, isPending }
}
