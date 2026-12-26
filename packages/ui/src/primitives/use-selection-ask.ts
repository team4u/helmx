import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { isImeComposingEvent } from './primitive-helpers.js'
import type { SelectionAnchorRect, SelectionAskBarPlacement } from './SelectionAskBar.js'

const MOBILE_SELECTION_MAX_WIDTH = 680
const TOUCH_SELECTION_DEBOUNCE_MS = 180
const TOUCH_VIEWPORT_MARGIN = 12
const NATIVE_TOP_MENU_FLIP_THRESHOLD = 100
const TOUCH_HANDLE_CLEARANCE = 40
const TOUCH_FLIPPED_MENU_CLEARANCE = 76
const KEYBOARD_HEIGHT_DELTA_PX = 100
const KEYBOARD_DOCK_BOTTOM_GAP = 10

export interface SelectionVisualViewportBox {
  readonly offsetTop: number
  readonly offsetLeft: number
  readonly width: number
  readonly height: number
  readonly layoutHeight: number
  readonly keyboardOpen: boolean
}

export interface ComputedTouchSelectionLayout {
  readonly mode: 'touch-floating' | 'bottom-dock'
  readonly useVisualViewportVars: boolean
  readonly vars: CSSProperties | undefined
}

export function observeVisualViewport(win: Window | null, onChange: () => void) {
  const viewport = win?.visualViewport
  if (!viewport) return
  viewport.addEventListener('resize', onChange)
  viewport.addEventListener('scroll', onChange)
  return () => {
    viewport.removeEventListener('resize', onChange)
    viewport.removeEventListener('scroll', onChange)
  }
}

export function readSelectionVisualViewport(win: Window | null): SelectionVisualViewportBox | null {
  if (!win) return null
  const layoutW = win.innerWidth > 0 ? win.innerWidth : 0
  const layoutH = win.innerHeight > 0 ? win.innerHeight : 0
  const vv = win.visualViewport
  const width = vv && vv.width > 0 ? vv.width : layoutW
  const height = vv && vv.height > 0 ? vv.height : layoutH
  if (width <= 0 || height <= 0) return null
  const offsetTop = vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0
  const offsetLeft = vv && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0
  const keyboardOpen = layoutH > 0 && vv !== undefined && vv !== null && vv.height > 0 && layoutH - vv.height >= KEYBOARD_HEIGHT_DELTA_PX
  return { offsetTop, offsetLeft, width, height, layoutHeight: layoutH || height, keyboardOpen }
}

export function computeTouchSelectionLayout(
  anchor: SelectionAnchorRect | null,
  vv: SelectionVisualViewportBox | null,
  measured: { width: number; height: number } | null,
  forceBottomDock = false,
  viewportTop = 0,
): ComputedTouchSelectionLayout {
  const w = measured && measured.width > 0 ? measured.width : 140
  const h = measured && measured.height > 0 ? measured.height : 40
  if (vv === null) return { mode: 'bottom-dock', useVisualViewportVars: false, vars: undefined }

  const vvTop = Math.max(vv.offsetTop, viewportTop)
  const vvLeft = vv.offsetLeft
  const vvBottom = vv.offsetTop + vv.height
  const minLeft = vvLeft + TOUCH_VIEWPORT_MARGIN
  const maxLeft = Math.max(minLeft, vvLeft + vv.width - w - TOUCH_VIEWPORT_MARGIN)
  const clampLeft = (rawLeft: number): number => Math.round(Math.min(Math.max(minLeft, rawLeft), maxLeft))

  const buildVisualViewportBottomDock = (): ComputedTouchSelectionLayout => {
    const needsVvPin = vv.keyboardOpen || vv.offsetTop > 0 || vvLeft > 0 || Math.abs(vv.layoutHeight - vv.height) >= 24
    if (!needsVvPin) return { mode: 'bottom-dock', useVisualViewportVars: false, vars: undefined }
    const top = Math.round(Math.max(vvTop + 8, vvBottom - h - KEYBOARD_DOCK_BOTTOM_GAP))
    const left = clampLeft(vvLeft + (vv.width - w) / 2)
    return {
      mode: 'bottom-dock',
      useVisualViewportVars: true,
      vars: {
        ['--helmx-sel-top' as string]: `${top}px`,
        ['--helmx-sel-left' as string]: `${left}px`,
      },
    }
  }

  if (forceBottomDock || vv.keyboardOpen || anchor === null) {
    return buildVisualViewportBottomDock()
  }

  const lastBottom = anchor.endBottom ?? anchor.bottom ?? (anchor.height !== undefined ? anchor.top + anchor.height : anchor.top + 20)
  // Native iOS/Android callout opens above the selection unless the selection is near the top edge, where it flips below.
  const clearance = anchor.top - vvTop < NATIVE_TOP_MENU_FLIP_THRESHOLD ? TOUCH_FLIPPED_MENU_CLEARANCE : TOUCH_HANDLE_CLEARANCE
  const candidateTop = lastBottom + clearance
  if (lastBottom >= vvTop && candidateTop + h <= vvBottom - TOUCH_VIEWPORT_MARGIN) {
    const centerX = anchor.centerX ?? (anchor.width !== undefined ? anchor.left + anchor.width / 2 : anchor.left + w / 2)
    return {
      mode: 'touch-floating',
      useVisualViewportVars: false,
      vars: {
        ['--helmx-sel-top' as string]: `${Math.round(candidateTop)}px`,
        ['--helmx-sel-left' as string]: `${clampLeft(centerX - w / 2)}px`,
      },
    }
  }

  return buildVisualViewportBottomDock()
}

export interface SelectionAskExtracted<TData> {
  readonly text: string
  readonly data: TData
}

export interface UseSelectionAskOptions<TData = string> {
  containerRef: RefObject<HTMLElement | null>
  enabled: boolean
  extract?: (container: HTMLElement, selection: Selection, range: Range) => SelectionAskExtracted<TData> | null
}

export interface UseSelectionAskContainerProps {
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void
  readonly onPointerUp: () => void
  readonly onMouseUp: () => void
  readonly onKeyUp: (event?: KeyboardEvent<HTMLElement>) => void
}

export interface UseSelectionAskResult<TData = string> {
  readonly open: boolean
  readonly text: string
  readonly data: TData | null
  readonly placement: SelectionAskBarPlacement
  readonly anchorRect: SelectionAnchorRect | null
  readonly sync: () => void
  readonly clear: (clearDomSelection?: boolean) => void
  readonly containerProps: UseSelectionAskContainerProps
}

interface SelectionAskState<TData> {
  readonly text: string
  readonly data: TData | null
  readonly placement: SelectionAskBarPlacement
  readonly anchorRect: SelectionAnchorRect | null
}

const emptyState = <TData,>(): SelectionAskState<TData> => ({ text: '', data: null, placement: 'floating', anchorRect: null })
const toAnchorRect = (first: DOMRect, last: DOMRect = first): SelectionAnchorRect => ({
  top: first.top,
  bottom: first.bottom,
  left: first.left,
  width: first.width,
  height: first.height,
  endBottom: last.bottom,
  centerX: last.left + last.width / 2,
})

function readSelectionAnchorRect(range: Range, container: HTMLElement): SelectionAnchorRect | null {
  const win = container.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const vw = win && win.innerWidth > 0 ? win.innerWidth : Number.POSITIVE_INFINITY
  const vh = win && win.innerHeight > 0 ? win.innerHeight : Number.POSITIVE_INFINITY
  const cr = container.getBoundingClientRect?.()
  const hasCr = cr !== undefined && cr.width > 0 && cr.height > 0
  const bounds = {
    top: hasCr ? Math.max(0, cr.top) : 0,
    bottom: hasCr ? Math.min(vh, cr.bottom) : vh,
    left: hasCr ? Math.max(0, cr.left) : 0,
    right: hasCr ? Math.min(vw, cr.right) : vw,
  }

  const rects = range.getClientRects?.()
  if (rects && rects.length > 0) {
    let firstValid: DOMRect | null = null
    let lastValid: DOMRect | null = null
    let firstVisible: DOMRect | null = null
    let lastVisible: DOMRect | null = null
    for (let i = 0; i < rects.length; i += 1) {
      const r = typeof rects.item === 'function' ? rects.item(i) : rects[i]
      if (!r || (r.width <= 0 && r.height <= 0)) continue
      firstValid ??= r
      lastValid = r
      if (r.bottom > bounds.top && r.top < bounds.bottom && r.right > bounds.left && r.left < bounds.right) {
        firstVisible ??= r
        lastVisible = r
      }
    }
    if (firstVisible) return toAnchorRect(firstVisible, lastVisible ?? firstVisible)
    if (firstValid) return toAnchorRect(firstValid, lastValid ?? firstValid)
  }

  const b = range.getBoundingClientRect?.()
  if (!b || (b.top === 0 && b.left === 0 && b.width === 0 && b.bottom === 0)) return null
  if (hasCr && b.top < bounds.top && b.bottom > bounds.bottom) {
    return {
      top: bounds.top, bottom: bounds.top + 20, left: Math.max(bounds.left, b.left),
      width: b.width, height: 20, endBottom: bounds.bottom, centerX: Math.max(bounds.left, b.left) + b.width / 2,
    }
  }
  return toAnchorRect(b)
}

export function useSelectionAsk<TData = string>({ containerRef, enabled, extract }: UseSelectionAskOptions<TData>): UseSelectionAskResult<TData> {
  const [state, setState] = useState<SelectionAskState<TData>>(emptyState)
  const extractRef = useRef(extract)
  extractRef.current = extract
  const lastPointerTypeRef = useRef<'mouse' | 'touch' | 'pen'>('mouse')
  const pointerDownActiveRef = useRef(false)
  const composingRef = useRef(false)
  const touchDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollSyncRafRef = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (touchDebounceTimerRef.current !== null) {
      clearTimeout(touchDebounceTimerRef.current)
      touchDebounceTimerRef.current = null
    }
  }, [])

  const clearScrollRaf = useCallback(() => {
    if (scrollSyncRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollSyncRafRef.current)
      scrollSyncRafRef.current = null
    }
  }, [])

  const clearFloating = useCallback(() => {
    setState((prev) => (prev.text !== '' && prev.placement === 'floating' ? emptyState<TData>() : prev))
  }, [])

  const clear = useCallback(
    (clearDomSelection = false) => {
      clearTimer()
      clearScrollRaf()
      setState((prev) => (prev.text === '' ? prev : emptyState<TData>()))
      if (clearDomSelection) {
        const doc = containerRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
        ;(doc?.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null))?.removeAllRanges?.()
      }
    },
    [clearScrollRaf, clearTimer, containerRef],
  )

  const isTouchOrNarrowContext = useCallback(() => {
    if (lastPointerTypeRef.current === 'touch' || lastPointerTypeRef.current === 'pen') return true
    const win = containerRef.current?.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    return win !== null && win.innerWidth > 0 && win.innerWidth <= MOBILE_SELECTION_MAX_WIDTH
  }, [containerRef])

  const sync = useCallback(() => {
    if (!enabled || composingRef.current) { clear(false); return }
    const container = containerRef.current
    if (!container) return
    const doc = container.ownerDocument
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const sel = doc.getSelection?.() ?? win?.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) { clear(false); return }
    const range = sel.getRangeAt(0)
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) { clear(false); return }

    const extracted = extractRef.current ? extractRef.current(container, sel, range) : { text: sel.toString() }
    const text = extracted?.text.trim()
    if (!extracted || !text) return clear(false)
    const data = 'data' in extracted ? extracted.data : text as unknown as TData
    const anchorRect = readSelectionAnchorRect(range, container)
    const placement = isTouchOrNarrowContext()
      ? computeTouchSelectionLayout(anchorRect, readSelectionVisualViewport(win), null).mode
      : 'floating'
    setState({ text, data, placement, anchorRect })
  }, [clear, containerRef, enabled, isTouchOrNarrowContext])

  const onPointerUp = useCallback(() => {
    pointerDownActiveRef.current = false
    if (!isTouchOrNarrowContext()) sync()
  }, [isTouchOrNarrowContext, sync])

  useEffect(() => {
    if (!enabled) {
      pointerDownActiveRef.current = false
      composingRef.current = false
      return clear(false)
    }
    if (typeof document === 'undefined') return
    const doc = containerRef.current?.ownerDocument ?? document
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const onSelectionChange = () => {
      if (composingRef.current) return
      if (isTouchOrNarrowContext()) {
        const sel = doc.getSelection?.() ?? win?.getSelection?.() ?? null
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) { clear(false); return }
        clearTimer()
        touchDebounceTimerRef.current = setTimeout(() => { touchDebounceTimerRef.current = null; sync() }, TOUCH_SELECTION_DEBOUNCE_MS)
      } else if (!pointerDownActiveRef.current) {
        sync()
      }
    }
    const controller = new AbortController()
    const { signal } = controller
    doc.addEventListener('selectionchange', onSelectionChange, { signal })
    doc.addEventListener('compositionstart', event => {
      if (event.target instanceof Node && containerRef.current?.contains(event.target)) {
        composingRef.current = true
        clear(false)
      }
    }, { signal, capture: true })
    doc.addEventListener('compositionend', () => { composingRef.current = false }, { signal, capture: true })
    win?.addEventListener('pointerup', () => {
      if (pointerDownActiveRef.current) onPointerUp()
    }, { signal })
    win?.addEventListener('pointercancel', () => { pointerDownActiveRef.current = false }, { signal })
    return () => {
      clearTimer()
      clearScrollRaf()
      composingRef.current = false
      controller.abort()
    }
  }, [clear, clearScrollRaf, clearTimer, containerRef, enabled, isTouchOrNarrowContext, onPointerUp, sync])

  const visible = enabled && state.text !== ''
  const floating = state.placement === 'floating'
  useEffect(() => {
    if (!visible || typeof document === 'undefined') return
    const doc = containerRef.current?.ownerDocument ?? document
    const scheduleSync = () => {
      if (typeof requestAnimationFrame !== 'function') return sync()
      if (scrollSyncRafRef.current !== null) return
      scrollSyncRafRef.current = requestAnimationFrame(() => {
        scrollSyncRafRef.current = null
        sync()
      })
    }
    const handleScroll = floating ? clearFloating : scheduleSync
    const onScroll = (event: Event) => {
      const container = containerRef.current
      if (container && (event.target === doc || (event.target instanceof Node && event.target.contains(container)))) handleScroll()
    }
    doc.addEventListener('scroll', onScroll, { capture: true, passive: true })
    const unobserve = floating ? undefined : observeVisualViewport(doc.defaultView ?? (typeof window !== 'undefined' ? window : null), scheduleSync)
    return () => {
      clearScrollRaf()
      doc.removeEventListener('scroll', onScroll, { capture: true })
      unobserve?.()
    }
  }, [clearFloating, clearScrollRaf, containerRef, floating, visible, sync])

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (event.target instanceof Element && event.target.closest('[data-helmx-selection-bar="true"]') !== null) return
      const pt = event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
      lastPointerTypeRef.current = pt
      if (pt === 'mouse' && event.button === 0) {
        pointerDownActiveRef.current = true
        clearFloating()
      }
    },
    [clearFloating],
  )
  const onKeyUp = useCallback(
    (event?: KeyboardEvent<HTMLElement>) => {
      if (composingRef.current || (event !== undefined && isImeComposingEvent(event.nativeEvent))) return
      sync()
    },
    [sync],
  )

  const containerProps = useMemo<UseSelectionAskContainerProps>(
    () => ({ onPointerDown, onPointerUp, onMouseUp: onPointerUp, onKeyUp }),
    [onPointerDown, onPointerUp, onKeyUp],
  )

  return { open: state.text !== '', ...state, sync, clear, containerProps }
}
