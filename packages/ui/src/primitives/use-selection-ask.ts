/**
 * Shared DOM text-selection tracker paired with `<SelectionAskBar>`.
 *
 * Handles:
 * - desktop mouse drag suppression (`pointerdown` hides floating bar until `pointerup`);
 * - touch/pen and narrow-viewport (`<= 680px`) `'bottom-dock'` mode with 150ms debounce;
 * - accurate multi-line / long-selection viewport anchoring via visible `Range.getClientRects()`;
 * - automatic floating dismissal when any ancestor (or the container itself) scrolls;
 * - optional domain metadata extraction (e.g. code/diff line ranges).
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react'
import type { SelectionAnchorRect, SelectionAskBarPlacement } from './SelectionAskBar.js'

const MOBILE_SELECTION_MAX_WIDTH = 680
const TOUCH_SELECTION_DEBOUNCE_MS = 150

export interface SelectionAskExtracted<TData> {
  readonly text: string
  readonly data: TData
}

export interface UseSelectionAskOptions<TData = string> {
  /** Selectable content container whose DOM text selections trigger the bar. */
  containerRef: RefObject<HTMLElement | null>
  /** Whether selection tracking is enabled (e.g. active tab, read mode, handler provided). */
  enabled: boolean
  /** Optional custom extractor attaching domain metadata (e.g. line numbers) to the selection. */
  extract?: (
    container: HTMLElement,
    selection: Selection,
    range: Range,
  ) => SelectionAskExtracted<TData> | null
}

export interface UseSelectionAskContainerProps {
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void
  readonly onPointerUp: () => void
  readonly onMouseUp: () => void
  readonly onKeyUp: () => void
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

function emptySelectionState<TData>(): SelectionAskState<TData> {
  return {
    text: '',
    data: null,
    placement: 'floating',
    anchorRect: null,
  }
}

function isNonZeroRect(rect: DOMRect | undefined | null): rect is DOMRect {
  return (
    rect !== undefined &&
    rect !== null &&
    (rect.top !== 0 || rect.left !== 0 || rect.width !== 0 || rect.bottom !== 0)
  )
}

function toAnchorRect(rect: DOMRect): SelectionAnchorRect {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    width: rect.width,
    height: rect.height,
  }
}

function intersectsBounds(
  rect: DOMRect,
  bounds: { top: number; bottom: number; left: number; right: number },
): boolean {
  return (
    rect.bottom > bounds.top &&
    rect.top < bounds.bottom &&
    rect.right > bounds.left &&
    rect.left < bounds.right
  )
}

function readSelectionAnchorRect(range: Range, container: HTMLElement): SelectionAnchorRect | null {
  const win = container.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  const vw = win !== null && win.innerWidth > 0 ? win.innerWidth : Number.POSITIVE_INFINITY
  const vh = win !== null && win.innerHeight > 0 ? win.innerHeight : Number.POSITIVE_INFINITY

  const containerRect = container.getBoundingClientRect?.()
  const hasContainerRect =
    containerRect !== undefined && containerRect.width > 0 && containerRect.height > 0
  const visibleBounds = {
    top: hasContainerRect ? Math.max(0, containerRect.top) : 0,
    bottom: hasContainerRect ? Math.min(vh, containerRect.bottom) : vh,
    left: hasContainerRect ? Math.max(0, containerRect.left) : 0,
    right: hasContainerRect ? Math.min(vw, containerRect.right) : vw,
  }

  const clientRects = range.getClientRects?.()
  if (clientRects !== undefined && clientRects.length > 0) {
    let firstNonDegenerate: DOMRect | null = null
    for (let i = 0; i < clientRects.length; i += 1) {
      const rect = clientRects.item(i)
      if (rect === null || (rect.width <= 0 && rect.height <= 0)) continue
      if (firstNonDegenerate === null) firstNonDegenerate = rect
      if (intersectsBounds(rect, visibleBounds)) {
        return toAnchorRect(rect)
      }
    }
    if (firstNonDegenerate !== null) {
      return toAnchorRect(firstNonDegenerate)
    }
  }

  const bounding = range.getBoundingClientRect?.()
  if (!isNonZeroRect(bounding)) return null
  if (hasContainerRect && bounding.top < visibleBounds.top && bounding.bottom > visibleBounds.bottom) {
    return {
      top: visibleBounds.top,
      bottom: visibleBounds.top + 20,
      left: Math.max(visibleBounds.left, bounding.left),
      width: bounding.width,
      height: 20,
    }
  }
  return toAnchorRect(bounding)
}

export function useSelectionAsk<TData = string>({
  containerRef,
  enabled,
  extract,
}: UseSelectionAskOptions<TData>): UseSelectionAskResult<TData> {
  const [state, setState] = useState<SelectionAskState<TData>>(() => emptySelectionState<TData>())
  const extractRef = useRef(extract)
  extractRef.current = extract
  const lastPointerTypeRef = useRef<'mouse' | 'touch' | 'pen'>('mouse')
  const pointerDownActiveRef = useRef(false)
  const touchDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearDebounceTimer = useCallback((): void => {
    if (touchDebounceTimerRef.current !== null) {
      clearTimeout(touchDebounceTimerRef.current)
      touchDebounceTimerRef.current = null
    }
  }, [])

  const clearFloating = useCallback((): void => {
    setState((prev) =>
      prev.text !== '' && prev.placement === 'floating' ? emptySelectionState<TData>() : prev,
    )
  }, [])

  const clear = useCallback(
    (clearDomSelection = false): void => {
      clearDebounceTimer()
      setState((prev) => (prev.text === '' ? prev : emptySelectionState<TData>()))
      if (clearDomSelection) {
        const doc = containerRef.current?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined)
        const sel = doc?.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
        sel?.removeAllRanges?.()
      }
    },
    [clearDebounceTimer, containerRef],
  )

  const isBottomDockContext = useCallback((): boolean => {
    if (lastPointerTypeRef.current === 'touch' || lastPointerTypeRef.current === 'pen') return true
    const win = containerRef.current?.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    return win !== null && win.innerWidth > 0 && win.innerWidth <= MOBILE_SELECTION_MAX_WIDTH
  }, [containerRef])

  const sync = useCallback((): void => {
    if (!enabled) {
      clear(false)
      return
    }
    const container = containerRef.current
    if (container === null) return
    const doc = container.ownerDocument
    const sel = doc.getSelection?.() ?? doc.defaultView?.getSelection?.() ?? (typeof window !== 'undefined' ? window.getSelection?.() : null)
    if (sel === null || sel === undefined || sel.isCollapsed || sel.rangeCount === 0) {
      clear(false)
      return
    }
    const range = sel.getRangeAt(0)
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      clear(false)
      return
    }
    const customExtract = extractRef.current
    let text: string
    let data: TData
    if (customExtract !== undefined) {
      const extracted = customExtract(container, sel, range)
      if (extracted === null || extracted.text.trim() === '') {
        clear(false)
        return
      }
      text = extracted.text.trim()
      data = extracted.data
    } else {
      text = sel.toString().trim()
      if (text === '') {
        clear(false)
        return
      }
      data = text as unknown as TData
    }
    const placement: SelectionAskBarPlacement = isBottomDockContext() ? 'bottom-dock' : 'floating'
    const anchorRect = placement === 'floating' ? readSelectionAnchorRect(range, container) : null
    setState({ text, data, placement, anchorRect })
  }, [clear, containerRef, enabled, isBottomDockContext])

  useEffect(() => {
    if (!enabled) {
      pointerDownActiveRef.current = false
      clear(false)
    }
  }, [enabled, clear])

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return
    const doc = containerRef.current?.ownerDocument ?? document
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)

    const handleSelectionChange = (): void => {
      if (isBottomDockContext()) {
        const sel = doc.getSelection?.() ?? win?.getSelection?.() ?? null
        if (sel === null || sel.isCollapsed || sel.rangeCount === 0) {
          clear(false)
          return
        }
        clearDebounceTimer()
        touchDebounceTimerRef.current = setTimeout(() => {
          touchDebounceTimerRef.current = null
          sync()
        }, TOUCH_SELECTION_DEBOUNCE_MS)
        return
      }
      if (!pointerDownActiveRef.current) sync()
    }

    const handleWindowPointerUp = (): void => {
      if (!pointerDownActiveRef.current) return
      pointerDownActiveRef.current = false
      if (!isBottomDockContext()) sync()
    }

    doc.addEventListener('selectionchange', handleSelectionChange)
    win?.addEventListener('pointerup', handleWindowPointerUp)
    return () => {
      clearDebounceTimer()
      doc.removeEventListener('selectionchange', handleSelectionChange)
      win?.removeEventListener('pointerup', handleWindowPointerUp)
    }
  }, [clear, clearDebounceTimer, containerRef, enabled, isBottomDockContext, sync])

  const hasFloatingSelection = enabled && state.text !== '' && state.placement === 'floating'

  useEffect(() => {
    if (!hasFloatingSelection || typeof document === 'undefined') return
    const doc = containerRef.current?.ownerDocument ?? document
    const handleScroll = (event: Event): void => {
      const container = containerRef.current
      if (container === null) return
      const target = event.target
      if (target === doc || (target instanceof Node && target.contains(container))) {
        clearFloating()
      }
    }
    doc.addEventListener('scroll', handleScroll, { capture: true, passive: true })
    return () => {
      doc.removeEventListener('scroll', handleScroll, { capture: true })
    }
  }, [clearFloating, containerRef, hasFloatingSelection])

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>): void => {
      const pointerType =
        event.pointerType === 'touch' || event.pointerType === 'pen' ? event.pointerType : 'mouse'
      lastPointerTypeRef.current = pointerType
      if (pointerType === 'mouse' && event.button === 0) {
        pointerDownActiveRef.current = true
        clearFloating()
      }
    },
    [clearFloating],
  )

  const onPointerUp = useCallback((): void => {
    pointerDownActiveRef.current = false
    if (!isBottomDockContext()) sync()
  }, [isBottomDockContext, sync])

  const containerProps = useMemo<UseSelectionAskContainerProps>(
    () => ({
      onPointerDown,
      onPointerUp,
      onMouseUp: onPointerUp,
      onKeyUp: sync,
    }),
    [onPointerDown, onPointerUp, sync],
  )

  return {
    open: state.text !== '',
    text: state.text,
    data: state.data,
    placement: state.placement,
    anchorRect: state.anchorRect,
    sync,
    clear,
    containerProps,
  }
}
