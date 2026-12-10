/**
 * Shared zoom & pan interactive canvas stage for diagrams and images (`@helmx/ui`).
 *
 * Supports:
 * - crisp native-resolution zoom: when `intrinsicSize` is supplied and the stage
 *   is measured, scales actual layout `width`/`height` (`fitted * scale`) at
 *   integer pixel coordinates with pure 2D `translate(x, y)`, avoiding GPU 1x
 *   composited bitmap texture stretching on high-DPI images and vector SVGs;
 * - mouse wheel zoom & double-click zoom/reset;
 * - single-pointer drag panning with pointer capture;
 * - two-pointer pinch-to-zoom anchored around the pinch midpoint and seamless
 *   2->1 pointer transition back to pan without coordinate jumps;
 * - optional keyboard shortcuts (`+`/`-`/`0`/`1`) and floating zoom HUD controls;
 * - `touch-action: none` + `overscroll-behavior: none` so mobile drawer/page
 *   scroll gestures never fight canvas manipulation.
 *
 * Exports ONLY the `ZoomPanStage` component and TS types (Fast Refresh friendly).
 */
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
  /** Controlled zoom factor (`1` = 100%). Omit for uncontrolled mode. */
  scale?: number
  onScaleChange?: (scale: number) => void
  /** Controlled translation offset in CSS pixels. Omit for uncontrolled mode. */
  offset?: ZoomPanOffset
  onOffsetChange?: (offset: ZoomPanOffset) => void
  minScale?: number
  maxScale?: number
  wheelStep?: number
  /** Intrinsic natural/viewBox dimensions for crisp layout-sized zooming. */
  intrinsicSize?: ZoomPanSize | null
  /** Allow small vector assets (e.g. Mermaid SVG) to upscale and fill the stage cleanly at 100%. */
  allowUpscale?: boolean
  /** Maximum initial upscale factor when `allowUpscale` is `true` (default `4`). */
  maxUpscale?: number
  /** Symmetric stage padding around fitted content at 100% scale (default `24`). */
  fitPadding?: number
  /** Transform plane alignment (`'center'` default). */
  align?: ZoomPanAlign
  /** Double-click / double-tap toggles between 1x and 2x instead of always resetting to 1x. */
  doubleTapToggleZoom?: boolean
  /** Enable container-scoped `+`/`=`/`-`/`_`/`0`/`1` zoom and arrow-key panning when focused (default `true`). */
  enableKeyboardShortcuts?: boolean
  /** Accessible name for the focusable zoom canvas region. */
  'aria-label'?: string
  /** Render compact floating zoom controls in the bottom-right corner. */
  showControls?: boolean
  controlsLabels?: ZoomPanControlsLabels
  /** Changing this key resets uncontrolled scale & offset to `{ scale: 1, offset: { x: 0, y: 0 } }`. */
  resetKey?: string | number
  className?: string
  planeClassName?: string
  children: ReactNode
}

function trySetPointerCapture(el: HTMLDivElement, pointerId: number): void {
  try {
    el.setPointerCapture?.(pointerId)
  } catch {
    // Synthetic events in unit/DOM test harnesses may lack active pointer state.
  }
}

function tryReleasePointerCapture(el: HTMLDivElement, pointerId: number): void {
  try {
    el.releasePointerCapture?.(pointerId)
  } catch {
    // Ignore already-released synthetic pointers.
  }
}

function readStageSize(el: HTMLDivElement): ZoomPanSize | null {
  const cw = el.clientWidth
  const ch = el.clientHeight
  if (cw > 0 && ch > 0) return { width: cw, height: ch }
  const rect = el.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) {
    return { width: Math.round(rect.width), height: Math.round(rect.height) }
  }
  return null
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
  const pinchAnchorRef = useRef<{
    startDist: number
    startScale: number
    startOffset: ZoomPanOffset
    startMidpoint: ZoomPanOffset
  } | null>(null)

  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const offsetRef = useRef(offset)
  offsetRef.current = offset
  const onScaleChangeRef = useRef(onScaleChange)
  onScaleChangeRef.current = onScaleChange
  const onOffsetChangeRef = useRef(onOffsetChange)
  onOffsetChangeRef.current = onOffsetChange
  const isScaleControlled = controlledScale !== undefined
  const isOffsetControlled = controlledOffset !== undefined

  useEffect(() => {
    const el = stageRef.current
    if (el === null) return

    const syncStageSize = (): void => {
      const next = readStageSize(el)
      setStageSize((prev) => {
        if (next === null) return prev === null ? prev : null
        if (prev !== null && prev.width === next.width && prev.height === next.height) return prev
        return next
      })
    }

    syncStageSize()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(syncStageSize) : null
    ro?.observe(el)
    const hasWindow = typeof window !== 'undefined'
    if (hasWindow) window.addEventListener('resize', syncStageSize)
    return () => {
      ro?.disconnect()
      if (hasWindow) window.removeEventListener('resize', syncStageSize)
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
      scaleRef.current = clamped
      if (!isScaleControlled) setInternalScale(clamped)
      onScaleChangeRef.current?.(clamped)
    },
    [isScaleControlled, minScale, maxScale],
  )

  const commitOffset = useCallback(
    (next: ZoomPanOffset) => {
      offsetRef.current = next
      if (!isOffsetControlled) setInternalOffset(next)
      onOffsetChangeRef.current?.(next)
    },
    [isOffsetControlled],
  )

  const resetView = useCallback(() => {
    commitScale(1)
    commitOffset({ x: 0, y: 0 })
  }, [commitScale, commitOffset])

  const zoomBy = useCallback(
    (delta: number, anchorOffset?: ZoomPanOffset) => {
      const next = computeZoomStep(
        scaleRef.current,
        offsetRef.current,
        delta,
        minScale,
        maxScale,
        anchorOffset,
      )
      commitScale(next.scale)
      if (next.offset.x !== offsetRef.current.x || next.offset.y !== offsetRef.current.y) {
        commitOffset(next.offset)
      }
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
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          anchorOffset = {
            x: e.clientX - (rect.left + rect.width / 2),
            y: align === 'top' ? e.clientY - rect.top : e.clientY - (rect.top + rect.height / 2),
          }
        }
      }
      zoomBy(e.deltaY < 0 ? wheelStep : -wheelStep, anchorOffset)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [align, wheelStep, zoomBy])

  const KEYBOARD_PAN_STEP = 40

  const handleStageKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>): void => {
      if (!enableKeyboardShortcuts || e.defaultPrevented || isImeComposingEvent(e)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target as HTMLElement | null
      if (
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomBy(wheelStep)
        return
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        zoomBy(-wheelStep)
        return
      }
      if (e.shiftKey) return
      if (e.key === '0' || e.key === '1') {
        e.preventDefault()
        resetView()
        return
      }
      const cur = offsetRef.current
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        commitOffset({ x: cur.x, y: cur.y + KEYBOARD_PAN_STEP })
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        commitOffset({ x: cur.x, y: cur.y - KEYBOARD_PAN_STEP })
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        commitOffset({ x: cur.x + KEYBOARD_PAN_STEP, y: cur.y })
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        commitOffset({ x: cur.x - KEYBOARD_PAN_STEP, y: cur.y })
      }
    },
    [enableKeyboardShortcuts, wheelStep, zoomBy, resetView, commitOffset],
  )

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, [data-zoom-pan-ignore="true"]') !== null) return
    if (e.pointerType === 'mouse' && e.button !== 0) return

    trySetPointerCapture(e.currentTarget, e.pointerId)
    const pointers = pointersRef.current
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })

    if (pointers.size === 1) {
      pinchAnchorRef.current = null
      panAnchorRef.current = {
        pointerId: e.pointerId,
        sx: e.clientX,
        sy: e.clientY,
        bx: offsetRef.current.x,
        by: offsetRef.current.y,
      }
      setDragging(true)
    } else if (pointers.size >= 2) {
      const [p1, p2] = Array.from(pointers.values())
      if (p1 !== undefined && p2 !== undefined) {
        panAnchorRef.current = null
        pinchAnchorRef.current = {
          startDist: pointerDistance(p1, p2),
          startScale: scaleRef.current,
          startOffset: offsetRef.current,
          startMidpoint: pointerMidpoint(p1, p2),
        }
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
      if (p1 === undefined || p2 === undefined) return
      const currentDist = pointerDistance(p1, p2)
      const currentMidpoint = pointerMidpoint(p1, p2)
      const rect = stageRef.current?.getBoundingClientRect()
      const stageCenter: ZoomPanOffset =
        rect !== undefined
          ? {
              x: rect.left + rect.width / 2,
              y: align === 'top' ? rect.top : rect.top + rect.height / 2,
            }
          : pinchAnchorRef.current.startMidpoint

      const next = computePinchTransform({
        startDist: pinchAnchorRef.current.startDist,
        currentDist,
        startScale: pinchAnchorRef.current.startScale,
        startOffset: pinchAnchorRef.current.startOffset,
        startMidpoint: pinchAnchorRef.current.startMidpoint,
        currentMidpoint,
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
      commitOffset({
        x: Math.round(pan.bx + e.clientX - pan.sx),
        y: Math.round(pan.by + e.clientY - pan.sy),
      })
    }
  }

  const endPointer = (e: PointerEvent<HTMLDivElement>): void => {
    tryReleasePointerCapture(e.currentTarget, e.pointerId)
    const pointers = pointersRef.current
    if (!pointers.has(e.pointerId)) return
    pointers.delete(e.pointerId)
    pinchAnchorRef.current = null

    if (pointers.size === 1) {
      const [remaining] = Array.from(pointers.entries())
      if (remaining !== undefined) {
        panAnchorRef.current = {
          pointerId: remaining[0],
          sx: remaining[1].x,
          sy: remaining[1].y,
          bx: offsetRef.current.x,
          by: offsetRef.current.y,
        }
        return
      }
    }

    panAnchorRef.current = null
    setDragging(false)
  }

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, [data-zoom-pan-ignore="true"]') !== null) return
    const next = computeDoubleTapZoom(scaleRef.current, minScale, maxScale, doubleTapToggleZoom)
    commitScale(next.scale)
    commitOffset(next.offset)
  }

  const fittedBaseSize = useMemo(() => {
    if (intrinsicSize === undefined || intrinsicSize === null || stageSize === null) return null
    return computeContainSize(intrinsicSize, stageSize, {
      padding: fitPadding,
      allowUpscale,
      maxUpscale,
    })
  }, [intrinsicSize, stageSize, fitPadding, allowUpscale, maxUpscale])

  const isLayoutSized = fittedBaseSize !== null && stageSize !== null
  let planeStyle: CSSProperties
  if (isLayoutSized) {
    const scaledWidth = Math.max(1, Math.round(fittedBaseSize.width * scale))
    const scaledHeight = Math.max(1, Math.round(fittedBaseSize.height * scale))
    const left = Math.round((stageSize.width - scaledWidth) / 2)
    const top = align === 'top' ? fitPadding : Math.round((stageSize.height - scaledHeight) / 2)
    planeStyle = {
      left: `${left}px`,
      top: `${top}px`,
      width: `${scaledWidth}px`,
      height: `${scaledHeight}px`,
      transform: `translate(${offset.x}px, ${offset.y}px)`,
    }
  } else {
    planeStyle = {
      transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
    }
  }

  const zoomInLabel = controlsLabels?.zoomIn ?? t(uiCopy.zoomIn)
  const zoomOutLabel = controlsLabels?.zoomOut ?? t(uiCopy.zoomOut)
  const resetLabel = controlsLabels?.reset ?? t(uiCopy.resetZoom)

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      role="region"
      aria-label={ariaLabel ?? t(uiCopy.zoomableCanvas)}
      className={joinClass(
        'helmx-zoom-stage',
        align === 'top' && !isLayoutSized ? 'helmx-zoom-stage-top' : undefined,
        dragging ? 'is-dragging' : undefined,
        className,
      )}
      onKeyDown={handleStageKeyDown}
      onDoubleClick={onDoubleClick}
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
          <IconButton
            variant="ghost"
            size="xs"
            icon="zoom-out"
            label={zoomOutLabel}
            onClick={() => zoomBy(-wheelStep)}
          />
          <IconButton
            variant="ghost"
            size="xs"
            icon="zoom-in"
            label={zoomInLabel}
            onClick={() => zoomBy(wheelStep)}
          />
          <Button variant="ghost" size="xs" onClick={resetView} title={resetLabel}>
            {resetLabel}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
