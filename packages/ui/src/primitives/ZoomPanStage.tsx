/**
 * Shared zoom & pan interactive canvas stage for diagrams and images (`@helmx/ui`).
 *
 * Supports:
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
import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { Badge } from './Badge.js'
import { Button, IconButton } from './Button.js'
import {
  ZOOM_PAN_MAX_SCALE,
  ZOOM_PAN_MIN_SCALE,
  ZOOM_PAN_STEP,
  clampZoomScale,
  computeDoubleTapZoom,
  computePinchTransform,
  pointerDistance,
  pointerMidpoint,
  type ZoomPanOffset,
} from './zoom-pan-model.js'

export type { ZoomPanOffset }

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
  /** Transform plane alignment (`'center'` for images/media, `'top'` for tall Mermaid graphs). */
  align?: ZoomPanAlign
  /** Double-click / double-tap toggles between 1x and 2x instead of always resetting to 1x. */
  doubleTapToggleZoom?: boolean
  /** Enable window `+`/`=` / `-`/`_` / `0`/`1` keyboard shortcuts while mounted. */
  enableKeyboardShortcuts?: boolean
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

export function ZoomPanStage({
  scale: controlledScale,
  onScaleChange,
  offset: controlledOffset,
  onOffsetChange,
  minScale = ZOOM_PAN_MIN_SCALE,
  maxScale = ZOOM_PAN_MAX_SCALE,
  wheelStep = ZOOM_PAN_STEP,
  align = 'center',
  doubleTapToggleZoom = false,
  enableKeyboardShortcuts = false,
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
    (delta: number) => {
      commitScale(scaleRef.current + delta)
    },
    [commitScale],
  )

  useEffect(() => {
    const el = stageRef.current
    if (el === null) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      zoomBy(e.deltaY < 0 ? wheelStep : -wheelStep)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [wheelStep, zoomBy])

  useEffect(() => {
    if (!enableKeyboardShortcuts || typeof window === 'undefined') return
    const onKeyDown = (e: KeyboardEvent): void => {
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
      if (e.key === '+' || e.key === '=') zoomBy(wheelStep)
      else if (e.key === '-' || e.key === '_') zoomBy(-wheelStep)
      else if (e.key === '0' || e.key === '1') resetView()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enableKeyboardShortcuts, wheelStep, zoomBy, resetView])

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

  const zoomInLabel = controlsLabels?.zoomIn ?? t(uiCopy.zoomIn)
  const zoomOutLabel = controlsLabels?.zoomOut ?? t(uiCopy.zoomOut)
  const resetLabel = controlsLabels?.reset ?? t(uiCopy.resetZoom)

  return (
    <div
      ref={stageRef}
      className={joinClass(
        'helmx-zoom-stage',
        align === 'top' ? 'helmx-zoom-stage-top' : undefined,
        dragging ? 'is-dragging' : undefined,
        className,
      )}
      onDoubleClick={onDoubleClick}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPointer}
      onPointerCancel={endPointer}
    >
      <div
        className={joinClass(
          'helmx-zoom-plane',
          align === 'top' ? 'helmx-zoom-plane-top' : undefined,
          planeClassName,
        )}
        style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})` }}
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
