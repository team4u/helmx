import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { Badge } from './InlineTags.js'
import { Button, IconButton } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'
import {
  ZOOM_PAN_DEFAULT_MAX_UPSCALE,
  ZOOM_PAN_DEFAULT_PADDING,
  ZOOM_PAN_MAX_SCALE,
  ZOOM_PAN_MIN_SCALE,
  ZOOM_PAN_STEP,
  clampZoomScale,
  computeContainSize,
  computeDoubleTapZoom,
  computePinchTransform,
  computeZoomStep,
  pointerDistance,
  pointerMidpoint,
  type ZoomPanOffset,
  type ZoomPanSize,
} from './zoom-pan-model.js'

export type { ZoomPanOffset, ZoomPanSize }
export type ZoomPanAlign = 'center' | 'top'
export interface ZoomPanControlsLabels {
  zoomIn?: string
  zoomOut?: string
  reset?: string
}

export interface ZoomPanStageProps {
  scale?: number
  onScaleChange?: (scale: number) => void
  offset?: ZoomPanOffset
  onOffsetChange?: (offset: ZoomPanOffset) => void
  minScale?: number
  maxScale?: number
  wheelStep?: number
  intrinsicSize?: ZoomPanSize | null
  allowUpscale?: boolean
  maxUpscale?: number
  fitPadding?: number
  align?: ZoomPanAlign
  doubleTapToggleZoom?: boolean
  enableKeyboardShortcuts?: boolean
  'aria-label'?: string
  showControls?: boolean
  controlsLabels?: ZoomPanControlsLabels
  resetKey?: string | number
  className?: string
  planeClassName?: string
  children: ReactNode
}

const KEYBOARD_PAN_STEP = 40

function readStageSize(el: HTMLDivElement): ZoomPanSize | null {
  if (el.clientWidth > 0 && el.clientHeight > 0) return { width: el.clientWidth, height: el.clientHeight }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? { width: Math.round(rect.width), height: Math.round(rect.height) } : null
}

export function ZoomPanStage({
  scale: controlledScale,
  onScaleChange,
  offset: controlledOffset,
  onOffsetChange,
  minScale = ZOOM_PAN_MIN_SCALE,
  maxScale = ZOOM_PAN_MAX_SCALE,
  wheelStep = ZOOM_PAN_STEP,
  intrinsicSize,
  allowUpscale = false,
  maxUpscale = ZOOM_PAN_DEFAULT_MAX_UPSCALE,
  fitPadding = ZOOM_PAN_DEFAULT_PADDING,
  align = 'center',
  doubleTapToggleZoom = false,
  enableKeyboardShortcuts = true,
  'aria-label': ariaLabel,
  showControls = false,
  controlsLabels,
  resetKey,
  className,
  planeClassName,
  children,
}: ZoomPanStageProps): ReactNode {
  const t = useUiTranslator()
  const [internalScale, setInternalScale] = useState(1)
  const [internalOffset, setInternalOffset] = useState<ZoomPanOffset>({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [stageSize, setStageSize] = useState<ZoomPanSize | null>(null)

  const scale = controlledScale ?? internalScale
  const offset = controlledOffset ?? internalOffset
  const stageRef = useRef<HTMLDivElement | null>(null)
  const pointersRef = useRef(new Map<number, ZoomPanOffset>())
  const panAnchorRef = useRef<{ pointerId: number; sx: number; sy: number; bx: number; by: number } | null>(null)
  const pinchAnchorRef = useRef<{ startDist: number; startScale: number; startOffset: ZoomPanOffset; startMidpoint: ZoomPanOffset } | null>(null)
  const latestRef = useRef({ scale, offset, onScaleChange, onOffsetChange })
  latestRef.current = { scale, offset, onScaleChange, onOffsetChange }
  const isScaleControlled = controlledScale !== undefined
  const isOffsetControlled = controlledOffset !== undefined

  useEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const sync = () => {
      const next = readStageSize(el)
      setStageSize((prev) => (next === null ? (prev === null ? prev : null) : prev !== null && prev.width === next.width && prev.height === next.height ? prev : next))
    }
    sync()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null
    ro?.observe(el)
    if (typeof window !== 'undefined') window.addEventListener('resize', sync)
    return () => {
      ro?.disconnect()
      if (typeof window !== 'undefined') window.removeEventListener('resize', sync)
    }
  }, [intrinsicSize?.width, intrinsicSize?.height])

  const prevResetKeyRef = useRef(resetKey)
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return
    prevResetKeyRef.current = resetKey
    if (!isScaleControlled) setInternalScale(1)
    if (!isOffsetControlled) setInternalOffset({ x: 0, y: 0 })
    pointersRef.current.clear()
    panAnchorRef.current = null
    pinchAnchorRef.current = null
    setDragging(false)
  }, [resetKey, isScaleControlled, isOffsetControlled])

  const commitScale = useCallback(
    (next: number) => {
      const clamped = clampZoomScale(next, minScale, maxScale)
      latestRef.current.scale = clamped
      if (!isScaleControlled) setInternalScale(clamped)
      latestRef.current.onScaleChange?.(clamped)
    },
    [isScaleControlled, minScale, maxScale],
  )

  const commitOffset = useCallback(
    (next: ZoomPanOffset) => {
      latestRef.current.offset = next
      if (!isOffsetControlled) setInternalOffset(next)
      latestRef.current.onOffsetChange?.(next)
    },
    [isOffsetControlled],
  )

  const resetView = useCallback(() => {
    commitScale(1)
    commitOffset({ x: 0, y: 0 })
  }, [commitScale, commitOffset])

  const zoomBy = useCallback(
    (delta: number, anchorOffset?: ZoomPanOffset) => {
      const next = computeZoomStep(latestRef.current.scale, latestRef.current.offset, delta, minScale, maxScale, anchorOffset)
      commitScale(next.scale)
      if (next.offset.x !== latestRef.current.offset.x || next.offset.y !== latestRef.current.offset.y) commitOffset(next.offset)
    },
    [commitScale, commitOffset, minScale, maxScale],
  )

  useEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      let anchorOffset: ZoomPanOffset | undefined
      if (e.clientX !== 0 || e.clientY !== 0) {
        const rect = el.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0 && e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
          anchorOffset = { x: e.clientX - (rect.left + rect.width / 2), y: align === 'top' ? e.clientY - rect.top : e.clientY - (rect.top + rect.height / 2) }
        }
      }
      zoomBy(e.deltaY < 0 ? wheelStep : -wheelStep, anchorOffset)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [align, wheelStep, zoomBy])

  const handleStageKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (!enableKeyboardShortcuts || e.defaultPrevented || isImeComposingEvent(e) || e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomBy(wheelStep); return }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomBy(-wheelStep); return }
      if (e.shiftKey) return
      if (e.key === '0' || e.key === '1') { e.preventDefault(); resetView(); return }
      const panMap: Record<string, [number, number]> = {
        ArrowUp: [0, KEYBOARD_PAN_STEP],
        ArrowDown: [0, -KEYBOARD_PAN_STEP],
        ArrowLeft: [KEYBOARD_PAN_STEP, 0],
        ArrowRight: [-KEYBOARD_PAN_STEP, 0],
      }
      const delta = panMap[e.key]
      if (delta) {
        e.preventDefault()
        commitOffset({ x: latestRef.current.offset.x + delta[0], y: latestRef.current.offset.y + delta[1] })
      }
    },
    [enableKeyboardShortcuts, wheelStep, zoomBy, resetView, commitOffset],
  )

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if ((e.target as HTMLElement | null)?.closest('button, a, [data-zoom-pan-ignore="true"]') !== null) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    try { e.currentTarget.setPointerCapture?.(e.pointerId) } catch { /* synthetic events */ }
    const pointers = pointersRef.current
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.size === 1) {
      pinchAnchorRef.current = null
      panAnchorRef.current = { pointerId: e.pointerId, sx: e.clientX, sy: e.clientY, bx: latestRef.current.offset.x, by: latestRef.current.offset.y }
      setDragging(true)
    } else if (pointers.size >= 2) {
      const [p1, p2] = Array.from(pointers.values())
      if (p1 && p2) {
        panAnchorRef.current = null
        pinchAnchorRef.current = { startDist: pointerDistance(p1, p2), startScale: latestRef.current.scale, startOffset: latestRef.current.offset, startMidpoint: pointerMidpoint(p1, p2) }
        setDragging(true)
      }
    }
  }

  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const pointers = pointersRef.current
    if (!pointers.has(e.pointerId)) return
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.size >= 2 && pinchAnchorRef.current !== null) {
      const [p1, p2] = Array.from(pointers.values())
      if (!p1 || !p2) return
      const rect = stageRef.current?.getBoundingClientRect()
      const stageCenter: ZoomPanOffset = rect
        ? { x: rect.left + rect.width / 2, y: align === 'top' ? rect.top : rect.top + rect.height / 2 }
        : pinchAnchorRef.current.startMidpoint
      const next = computePinchTransform({
        ...pinchAnchorRef.current,
        currentDist: pointerDistance(p1, p2),
        currentMidpoint: pointerMidpoint(p1, p2),
        stageCenter,
        minScale,
        maxScale,
      })
      commitScale(next.scale)
      commitOffset(next.offset)
      return
    }
    const pan = panAnchorRef.current
    if (pointers.size === 1 && pan !== null && pan.pointerId === e.pointerId) {
      commitOffset({ x: Math.round(pan.bx + e.clientX - pan.sx), y: Math.round(pan.by + e.clientY - pan.sy) })
    }
  }

  const endPointer = (e: PointerEvent<HTMLDivElement>): void => {
    try { e.currentTarget.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
    const pointers = pointersRef.current
    if (!pointers.has(e.pointerId)) return
    pointers.delete(e.pointerId)
    pinchAnchorRef.current = null
    if (pointers.size === 1) {
      const [remaining] = Array.from(pointers.entries())
      if (remaining) {
        panAnchorRef.current = { pointerId: remaining[0], sx: remaining[1].x, sy: remaining[1].y, bx: latestRef.current.offset.x, by: latestRef.current.offset.y }
        return
      }
    }
    panAnchorRef.current = null
    setDragging(false)
  }

  const fittedBaseSize = useMemo(
    () => (intrinsicSize && stageSize ? computeContainSize(intrinsicSize, stageSize, { padding: fitPadding, allowUpscale, maxUpscale }) : null),
    [intrinsicSize, stageSize, fitPadding, allowUpscale, maxUpscale],
  )
  const isLayoutSized = fittedBaseSize !== null && stageSize !== null
  const planeStyle: CSSProperties = isLayoutSized
    ? (() => {
        const w = Math.max(1, Math.round(fittedBaseSize.width * scale))
        const h = Math.max(1, Math.round(fittedBaseSize.height * scale))
        return {
          left: `${Math.round((stageSize.width - w) / 2)}px`,
          top: `${align === 'top' ? fitPadding : Math.round((stageSize.height - h) / 2)}px`,
          width: `${w}px`,
          height: `${h}px`,
          transform: `translate(${offset.x}px, ${offset.y}px)`,
        }
      })()
    : { transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }

  const resetLabel = controlsLabels?.reset ?? t(uiCopy.resetZoom)

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      role="region"
      aria-label={ariaLabel ?? t(uiCopy.zoomableCanvas)}
      className={joinClass('helmx-zoom-stage', align === 'top' && !isLayoutSized ? 'helmx-zoom-stage-top' : undefined, dragging ? 'is-dragging' : undefined, className)}
      onKeyDown={handleStageKeyDown}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement | null)?.closest('button, a, [data-zoom-pan-ignore="true"]') !== null) return
        const next = computeDoubleTapZoom(latestRef.current.scale, minScale, maxScale, doubleTapToggleZoom)
        commitScale(next.scale)
        commitOffset(next.offset)
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
    >
      <div
        className={joinClass(
          'helmx-zoom-plane',
          align === 'top' && !isLayoutSized ? 'helmx-zoom-plane-top' : undefined,
          isLayoutSized ? 'helmx-zoom-plane-sized' : undefined,
          planeClassName,
        )}
        style={planeStyle}
      >
        {children}
      </div>
      {showControls ? (
        <div className="helmx-zoom-controls" data-zoom-pan-ignore="true">
          <Badge tone="neutral" mono className="tabular-nums">{Math.round(scale * 100)}%</Badge>
          <IconButton variant="ghost" size="xs" icon="zoom-out" label={controlsLabels?.zoomOut ?? t(uiCopy.zoomOut)} onClick={() => zoomBy(-wheelStep)} />
          <IconButton variant="ghost" size="xs" icon="zoom-in" label={controlsLabels?.zoomIn ?? t(uiCopy.zoomIn)} onClick={() => zoomBy(wheelStep)} />
          <Button variant="ghost" size="xs" onClick={resetView} title={resetLabel}>{resetLabel}</Button>
        </div>
      ) : null}
    </div>
  )
}
