import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { usePersistedState } from './ui-state-context.js'

const useViewportEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

export interface ReadingPositionOptions<T> {
  scopeKey: string
  scroller: RefObject<HTMLElement | null>
  active: boolean
  ready: boolean
  /** A navigation request or an in-memory viewport has priority during the initial open. */
  skipRestore?: boolean | string | number
  canSave?: () => boolean
  parse: (raw: unknown) => T | undefined
  /** Return null for the default position, or undefined if it cannot be measured. */
  capture: (scroller: HTMLElement) => T | null | undefined
  /** Return false while waiting for the target to be rendered. */
  restore: (scroller: HTMLElement, position: T) => boolean | void
}

export function useReadingPosition<T>(options: ReadingPositionOptions<T>) {
  const { scopeKey, scroller, active, ready, skipRestore, parse } = options
  const [stored, setStored, clear] = usePersistedState<T | null>('reading-position', null, { scopeKey, parse })
  const [cycle, setCycle] = useState(() => ({ scopeKey, position: stored }))
  if (cycle.scopeKey !== scopeKey) setCycle({ scopeKey, position: stored })
  const position = cycle.scopeKey === scopeKey ? cycle.position : stored
  const pending = active && !skipRestore ? position : null
  const optionsRef = useRef(options)
  optionsRef.current = options
  const pendingRef = useRef(position)
  pendingRef.current = position
  const ignoredTop = useRef<number | undefined>(undefined)
  const lastSkip = useRef<ReadingPositionOptions<T>['skipRestore']>(undefined)
  const waitForInput = useRef(false)
  const discardQueuedSave = useRef<(() => void) | undefined>(undefined)
  const cancel = useCallback(() => {
    if (pendingRef.current === null) return
    pendingRef.current = null
    setCycle((current) => current.scopeKey === scopeKey ? { scopeKey, position: null } : current)
  }, [scopeKey])
  const clearPosition = useCallback(() => { cancel(); discardQueuedSave.current?.(); clear() }, [cancel, clear])

  useViewportEffect(() => {
    if (lastSkip.current !== skipRestore) {
      lastSkip.current = skipRestore
      if (skipRestore) { waitForInput.current = true; discardQueuedSave.current?.() }
    }
    if (skipRestore) { cancel(); return }
    const element = scroller.current
    if (!active || !ready || pendingRef.current === null || !element || element.clientHeight === 0) return
    if (optionsRef.current.restore(element, pendingRef.current) === false) return
    ignoredTop.current = element.scrollTop
    cancel()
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
      const sameScope = optionsRef.current.scopeKey === scopeKey
      const measurable = sameScope && element.isConnected && element.clientHeight > 0
      const measured = measurable ? measure() : undefined
      const snapshot = measurable ? measured : lastMeasured
      discard()
      if (snapshot === null) clear()
      else if (snapshot !== undefined) setStored(snapshot)
    }
    const onScroll = (): void => {
      if (waitForInput.current || !optionsRef.current.ready || pendingRef.current !== null || ignoredTop.current === element.scrollTop) return
      ignoredTop.current = undefined
      if (timer === undefined) lastMeasured = measure()
      else clearTimeout(timer)
      timer = setTimeout(save, 200)
    }
    const onUserInput = (): void => { waitForInput.current = false; ignoredTop.current = undefined; cancel() }
    const onKeyDown = (event: KeyboardEvent): void => { if (SCROLL_KEYS.has(event.key)) onUserInput() }
    const onVisibility = (): void => { if (doc.visibilityState === 'hidden') save() }
    element.addEventListener('scroll', onScroll, { passive: true })
    element.addEventListener('wheel', onUserInput, { passive: true })
    element.addEventListener('pointerdown', onUserInput, { passive: true })
    element.addEventListener('keydown', onKeyDown)
    win?.addEventListener('pagehide', save)
    doc.addEventListener('visibilitychange', onVisibility)
    return () => {
      save()
      element.removeEventListener('scroll', onScroll)
      element.removeEventListener('wheel', onUserInput)
      element.removeEventListener('pointerdown', onUserInput)
      element.removeEventListener('keydown', onKeyDown)
      win?.removeEventListener('pagehide', save)
      doc.removeEventListener('visibilitychange', onVisibility)
      if (discardQueuedSave.current === discard) discardQueuedSave.current = undefined
      ignoredTop.current = undefined
    }
  }, [active, scroller, scopeKey, setStored, clear, cancel])

  const isPending = useCallback(() => pendingRef.current !== null && optionsRef.current.active && !optionsRef.current.skipRestore, [])
  return { pending, cancel, clear: clearPosition, isPending }
}
