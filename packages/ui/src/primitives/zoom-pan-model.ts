/**
 * Pure geometry and state-transform helpers for `ZoomPanStage`:
 * - scale clamping with stable 2-decimal precision;
 * - midpoint-anchored two-finger pinch transform;
 * - double-click / double-tap zoom toggle or reset.
 */

export const ZOOM_PAN_MIN_SCALE = 0.25
export const ZOOM_PAN_MAX_SCALE = 5
export const ZOOM_PAN_STEP = 0.2

export interface ZoomPanOffset {
  x: number
  y: number
}

export function clampZoomScale(
  scale: number,
  minScale: number = ZOOM_PAN_MIN_SCALE,
  maxScale: number = ZOOM_PAN_MAX_SCALE,
): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(maxScale, Math.max(minScale, Number(scale.toFixed(2))))
}

export function pointerDistance(a: ZoomPanOffset, b: ZoomPanOffset): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function pointerMidpoint(a: ZoomPanOffset, b: ZoomPanOffset): ZoomPanOffset {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

export interface ComputePinchTransformInput {
  startDist: number
  currentDist: number
  startScale: number
  startOffset: ZoomPanOffset
  startMidpoint: ZoomPanOffset
  currentMidpoint: ZoomPanOffset
  stageCenter: ZoomPanOffset
  minScale: number
  maxScale: number
}

/**
 * Compute new scale and translation offset for a two-pointer pinch gesture,
 * keeping the local point under `startMidpoint` anchored to `currentMidpoint`.
 */
export function computePinchTransform(input: ComputePinchTransformInput): {
  scale: number
  offset: ZoomPanOffset
} {
  const {
    startDist,
    currentDist,
    startScale,
    startOffset,
    startMidpoint,
    currentMidpoint,
    stageCenter,
    minScale,
    maxScale,
  } = input

  if (!Number.isFinite(startDist) || startDist <= 0 || !Number.isFinite(currentDist) || startScale <= 0) {
    return {
      scale: clampZoomScale(startScale, minScale, maxScale),
      offset: {
        x: Math.round(startOffset.x + (currentMidpoint.x - startMidpoint.x)),
        y: Math.round(startOffset.y + (currentMidpoint.y - startMidpoint.y)),
      },
    }
  }

  const nextScale = clampZoomScale(startScale * (currentDist / startDist), minScale, maxScale)
  const ratio = nextScale / startScale
  const m0x = startMidpoint.x - stageCenter.x
  const m0y = startMidpoint.y - stageCenter.y
  const m1x = currentMidpoint.x - stageCenter.x
  const m1y = currentMidpoint.y - stageCenter.y

  return {
    scale: nextScale,
    offset: {
      x: Math.round(m1x - (m0x - startOffset.x) * ratio),
      y: Math.round(m1y - (m0y - startOffset.y) * ratio),
    },
  }
}

export function computeDoubleTapZoom(
  currentScale: number,
  minScale: number,
  maxScale: number,
  toggle: boolean,
): { scale: number; offset: ZoomPanOffset } {
  if (toggle && Math.abs(currentScale - 1) < 0.05) {
    return {
      scale: clampZoomScale(Math.min(maxScale, 2), minScale, maxScale),
      offset: { x: 0, y: 0 },
    }
  }
  return {
    scale: clampZoomScale(1, minScale, maxScale),
    offset: { x: 0, y: 0 },
  }
}
